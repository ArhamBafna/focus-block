/**
 * Fake chrome.* environment for service-worker tests.
 *
 * Backs chrome.storage.local with a plain Map, chrome.alarms with recorded
 * calls, and chrome.declarativeNetRequest with an in-memory dynamic-rule
 * store plus counters so tests can assert exactly how many times the rules
 * engine was touched.
 */

/** A fake long-lived native messaging port, driven by the test. */
export interface FakeNativePort {
  name: string;
  messages: unknown[];
  /** Deliver a message from the host to the worker. */
  emitMessage(message: unknown): void;
  /** Close the port the way a crashed or missing host does. */
  disconnect(reason?: string): void;
}

export interface ChromeMockHandles {
  /** Backing store behind chrome.storage.local. */
  data: Map<string, unknown>;
  /** In-memory dynamic rules returned by getDynamicRules(). */
  dnrRules: chrome.declarativeNetRequest.Rule[];
  stats: {
    dnrUpdateCalls: number;
    rulesAdded: number;
    rulesRemoved: number;
  };
  createdAlarms: { name: string; info: unknown }[];
  clearedAlarms: string[];
  /** Ports opened with chrome.runtime.connectNative, oldest first. */
  nativePorts: FakeNativePort[];
  /** Listeners registered with chrome.alarms.onAlarm. */
  alarmListeners: ((alarm: { name: string }) => void)[];
  /** Trigger an alarm event on registered worker listeners. */
  emitAlarm(name: string): void;
  /** Listeners registered with chrome.runtime.onMessage. */
  runtimeMessageListeners: ((
    message: unknown,
    sender: { id?: string },
    sendResponse: (response?: unknown) => void
  ) => void)[];
  /** Deliver a popup message and return the first response the worker sends. */
  emitRuntimeMessage(
    message: unknown,
    sender?: { id?: string }
  ): Promise<unknown>;
}

export function installChromeMock(): ChromeMockHandles {
  const data = new Map<string, unknown>();
  const dnrRules: chrome.declarativeNetRequest.Rule[] = [];
  const stats = { dnrUpdateCalls: 0, rulesAdded: 0, rulesRemoved: 0 };
  const createdAlarms: { name: string; info: unknown }[] = [];
  const clearedAlarms: string[] = [];

  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  const localArea = {
    get(
      keys: string | string[] | Record<string, unknown> | null,
      callback?: (result: Record<string, unknown>) => void
    ): Promise<Record<string, unknown>> | void {
      const result: Record<string, unknown> = {};
      const collectKey = (key: string, fallback?: unknown) => {
        if (data.has(key)) result[key] = clone(data.get(key));
        else if (fallback !== undefined) result[key] = fallback;
      };
      if (typeof keys === "string") collectKey(keys);
      else if (Array.isArray(keys)) keys.forEach((key) => collectKey(key));
      else if (keys && typeof keys === "object")
        Object.entries(keys).forEach(([key, fallback]) => collectKey(key, fallback));

      if (callback) {
        callback(result);
        return;
      }
      return Promise.resolve(result);
    },
    set(items: Record<string, unknown>, callback?: () => void): Promise<void> | void {
      Object.entries(items).forEach(([key, value]) => data.set(key, clone(value)));
      if (callback) {
        callback();
        return;
      }
      return Promise.resolve();
    },
  };

  const nativePorts: FakeNativePort[] = [];
  const alarmListeners: ChromeMockHandles["alarmListeners"] = [];
  const runtimeMessageListeners: ChromeMockHandles["runtimeMessageListeners"] = [];

  const chromeLike = {
    runtime: {
      id: "test-extension-id",
      lastError: undefined as { message?: string } | undefined,
      getManifest: () => ({ version: "0.2.0" }) as { version: string },
      onMessage: { addListener: (fn: (typeof runtimeMessageListeners)[number]) => runtimeMessageListeners.push(fn) },
      /**
       * Default popup channel. Tests that need a specific envelope override
       * this with their own fake; this baseline applies list mutations to the
       * same storage map so popup ipc tests keep exercising real behavior.
       */
      sendMessage(message: unknown, callback?: (response?: unknown) => void) {
        if (runtimeMessageListeners.length > 0) {
          for (const listener of runtimeMessageListeners) {
            listener(message, { id: "test-extension-id" }, (response) => callback?.(response));
          }
          return;
        }
        const record = message as Record<string, unknown>;
        const type = String(record.type ?? "");
        const listKey =
          type === "list:add-blocklist" || type === "list:remove-blocklist"
            ? "blocklist"
            : type === "list:add-whitelist" || type === "list:remove-whitelist"
              ? "whitelist"
              : null;
        let result: unknown = null;
        if (listKey) {
          const entries = (data.get(listKey) as { id: number; domain: string }[] | undefined) ?? [];
          const domain = String(record.domain ?? "");
          if (type.startsWith("list:add-")) {
            const id = Date.now();
            data.set(listKey, [...entries, { id, domain }]);
            result = id;
          } else {
            data.set(listKey, entries.filter((entry) => entry.domain !== domain && entry.id !== record.id));
          }
        }
        callback?.({ ok: true, result });
      },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      connectNative: (name: string) => {
        const messageListeners: ((message: unknown) => void)[] = [];
        const disconnectListeners: (() => void)[] = [];
        const port: FakeNativePort & {
          postMessage(value: unknown): void;
          onMessage: { addListener(fn: (message: unknown) => void): void };
          onDisconnect: { addListener(fn: () => void): void };
        } = {
          name,
          messages: [],
          emitMessage(message: unknown) {
            messageListeners.forEach((fn) => fn(message));
          },
          disconnect(reason?: string) {
            chromeLike.runtime.lastError = reason ? { message: reason } : undefined;
            disconnectListeners.forEach((fn) => fn());
            chromeLike.runtime.lastError = undefined;
          },
          postMessage(value: unknown) {
            port.messages.push(value);
          },
          onMessage: { addListener: (fn) => messageListeners.push(fn) },
          onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
        };
        nativePorts.push(port);
        return port;
      },
    },
    storage: {
      local: localArea,
      sync: localArea,
      session: localArea,
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
    alarms: {
      create: (name: string, info: unknown) => {
        createdAlarms.push({ name, info });
      },
      clear: (name: string) => {
        clearedAlarms.push(name);
        return Promise.resolve(true);
      },
      onAlarm: { addListener: (fn: (alarm: { name: string }) => void) => alarmListeners.push(fn) },
    },
    declarativeNetRequest: {
      ResourceType: { MAIN_FRAME: 0, SUB_FRAME: 1 },
      RuleActionType: { ALLOW: 1, REDIRECT: 2 },
      async getDynamicRules() {
        return dnrRules.map(clone);
      },
      async updateDynamicRules(options: {
        removeRuleIds?: number[];
        addRules?: chrome.declarativeNetRequest.Rule[];
      }) {
        const removeIds = new Set(options.removeRuleIds ?? []);
        const nextRules = dnrRules.filter((rule) => !removeIds.has(rule.id));
        for (const rule of options.addRules ?? []) {
          nextRules.push(clone(rule));
        }

        const regexCount = nextRules.filter(
          (rule) => typeof (rule.condition as { regexFilter?: string })?.regexFilter === "string"
        ).length;
        if (regexCount > 1000) {
          throw new Error(`Exceeded MAX_NUMBER_OF_REGEX_RULES (1000): got ${regexCount}`);
        }
        if (nextRules.length > 30000) {
          throw new Error(`Exceeded MAX_NUMBER_OF_DYNAMIC_RULES (30000): got ${nextRules.length}`);
        }

        stats.dnrUpdateCalls += 1;
        stats.rulesRemoved += dnrRules.length - (dnrRules.length - removeIds.size);
        stats.rulesAdded += (options.addRules ?? []).length;
        dnrRules.splice(0, dnrRules.length, ...nextRules);
      },
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = chromeLike;

  return {
    data,
    dnrRules,
    stats,
    createdAlarms,
    clearedAlarms,
    nativePorts,
    alarmListeners,
    emitAlarm(name: string) {
      for (const listener of alarmListeners) {
        listener({ name });
      }
    },
    runtimeMessageListeners,
    emitRuntimeMessage(message, sender = {}) {
      return new Promise((resolve) => {
        for (const listener of runtimeMessageListeners) {
          listener(message, sender, (response) => resolve(response));
        }
      });
    },
  };
}
