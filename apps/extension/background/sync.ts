import {
  type ActiveSessionRecord,
  type DesktopMirrorActiveSessionRecord,
  type PendingSyncAction,
} from "../shared/storage-types";
import { buildRulesForSession, clearAllRules, installAndVerifyRules } from "./rules";
import {
  ALARM_NATIVE_RECONNECT,
  ALARM_NATIVE_SYNC,
  MAX_STORED_LIST_ENTRIES,
  NATIVE_HOST_NAME,
  NATIVE_MIRROR_MAX_UNVERIFIED_SEC,
  NATIVE_MIRROR_REFRESH_GRACE_SEC,
  clearMirror,
  finalizeActiveSession,
  runApplyBlockingStateUnlocked,
  runRequestReconcile,
  setIfChanged,
  storageGet,
  storageSet,
  withLock,
} from "./storage";
import { getActiveTemporaryAllows } from "./temp_allow";

// ── Chrome -> desktop site-list sync ──────────────────────────────────────────
//
// The service owns the authoritative SQLite lists. The popup is a peer client:
// it applies an edit locally for a responsive UI, records it in the durable
// queue, and hands it to the native host as soon as that channel is alive.

interface TaggedResponseData {
  kind: string;
  value: unknown;
}

interface NativeServiceResponse {
  ok: boolean;
  data?: TaggedResponseData;
  message?: string;
}

interface PendingNativeRequest {
  resolve: (response: NativeServiceResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Only one mutation is in flight: the host replies in order but has no id. */
let pendingNativeRequest: PendingNativeRequest | null = null;

function isTaggedResponseData(value: unknown): value is TaggedResponseData {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.kind === "string" && "value" in record;
}

function serviceResponseFromNativeMessage(message: unknown): NativeServiceResponse | null {
  if (!message || typeof message !== "object") return null;
  const record = message as Record<string, unknown>;
  if (record.status === "Ok") {
    if (!isTaggedResponseData(record.data)) return null;
    return {
      ok: true,
      data: record.data,
    };
  }
  if (record.status === "Err") {
    return {
      ok: false,
      message: typeof record.message === "string" ? record.message : undefined,
    };
  }
  return null;
}

function settleNativeRequest(result: NativeServiceResponse | Error): void {
  const pending = pendingNativeRequest;
  if (!pending) return;
  pendingNativeRequest = null;
  clearTimeout(pending.timer);
  if (result instanceof Error) pending.reject(result);
  else pending.resolve(result);
}

async function dispatchServiceRequest(
  request: Record<string, unknown>
): Promise<NativeServiceResponse> {
  const port = nativePolicyPort;
  if (!port) throw new Error("native service unavailable");
  if (pendingNativeRequest) throw new Error("another native request is already in flight");

  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => settleNativeRequest(new Error("native service timed out")),
      5000
    );
    pendingNativeRequest = { resolve, reject, timer };
    try {
      port.postMessage({ type: "service-request", request });
    } catch (error) {
      settleNativeRequest(new Error(error instanceof Error ? error.message : String(error)));
    }
  });
}

function ipcRequestFor(action: PendingSyncAction): Record<string, unknown> {
  switch (action.type) {
    case "add_blocklist":
      return { cmd: "AddBlocklist", data: { domain: action.domain, client_ts: action.timestamp } };
    case "remove_blocklist":
      // Browser mutations carry the domain string, never a database id.
      return {
        cmd: "RemoveBlocklistDomain",
        data: { domain: action.domain, client_ts: action.timestamp },
      };
    case "add_whitelist":
      return { cmd: "AddWhitelist", data: { domain: action.domain, client_ts: action.timestamp } };
    case "remove_whitelist":
      return {
        cmd: "RemoveWhitelistDomain",
        data: { domain: action.domain, client_ts: action.timestamp },
      };
  }
}

/** Undo one rejected optimistic edit. The domain is enough for every case. */
async function revertAction(action: PendingSyncAction): Promise<void> {
  const key: "blocklist" | "whitelist" = action.type.endsWith("blocklist")
    ? "blocklist"
    : "whitelist";
  const list = (await storageGet(key)) ?? [];
  const remaining = list.filter((entry) => entry.domain !== action.domain);
  if (action.type.startsWith("remove_")) {
    remaining.push({ id: Date.now(), domain: action.domain });
  }
  await storageSet(key, remaining);
}

let currentFlushPromise: Promise<void> | null = null;

export function flushPendingSyncActions(): Promise<void> {
  if (currentFlushPromise) {
    return currentFlushPromise;
  }
  if (!nativePolicyPort) {
    return Promise.resolve();
  }

  currentFlushPromise = (async () => {
    try {
      let rejection: { action: PendingSyncAction; message: string } | null = null;

      while (nativePolicyPort && !rejection) {
        let actionToProcess: PendingSyncAction | null = null;
        await withLock(async () => {
          const actions = ((await storageGet("pending_sync_actions")) ?? [])
            .slice()
            .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
          if (actions.length > 0) {
            actionToProcess = actions[0];
          }
        });

        if (!actionToProcess) {
          break;
        }

        const action: PendingSyncAction = actionToProcess;
        let response: NativeServiceResponse;
        try {
          response = await dispatchServiceRequest(ipcRequestFor(action));
        } catch {
          // "Unavailable" is retryable: keep the action for the next reconnect.
          break;
        }

        if (!response.ok) {
          const message = response.message ?? "Desktop service rejected the change";
          // An older native host may not allow write requests yet. That is a
          // transport capability gap, not a policy decision: keep the edit
          // queued instead of losing it or blaming the user's session.
          if (message.includes("native request is not allowed")) break;
          rejection = { action, message };
          break;
        }

        await withLock(async () => {
          const remaining = (await storageGet("pending_sync_actions")) ?? [];
          await storageSet(
            "pending_sync_actions",
            remaining.filter((queued) => queued.id !== action.id)
          );
        });
      }

      if (rejection) {
        const failed = rejection as { action: PendingSyncAction; message: string };
        await withLock(async () => {
          await revertAction(failed.action);
          const remaining = (await storageGet("pending_sync_actions")) ?? [];
          await storageSet(
            "pending_sync_actions",
            remaining.filter((queued) => queued.id !== failed.action.id)
          );
          await storageSet("sync_error", failed.message);
        });
        await runRequestReconcile();
        throw new Error(failed.message);
      }
    } finally {
      currentFlushPromise = null;
    }
  })();

  return currentFlushPromise;
}

export interface SiteListMutation {
  type?: string;
  domain?: string;
  id?: number;
}

/**
 * One popup list edit. The optimistic write and the queue entry are committed
 * under the mutation lock, then the queue is handed to the native host. A
 * service rejection throws after undoing the local change so the popup can
 * show the service's explanation.
 */
export async function mutateSiteList(message: SiteListMutation): Promise<number | null> {
  const blocklist =
    message.type === "list:add-blocklist" || message.type === "list:remove-blocklist";
  const whitelist =
    message.type === "list:add-whitelist" || message.type === "list:remove-whitelist";
  if (!blocklist && !whitelist) throw new Error("Unknown list mutation");

  const domain = message.domain;
  if (!domain) throw new Error("Missing domain");

  const isAdd = (message.type ?? "").startsWith("list:add-");
  const key: "blocklist" | "whitelist" = blocklist ? "blocklist" : "whitelist";

  const id = typeof message.id === "number" ? message.id : Date.now();
  await withLock(async () => {
    // Check active_session inside the lock so a concurrent session start
    // cannot slip between the guard and the list write.
    const active = await storageGet("active_session");
    if (active?.status === "active") {
      if (key === "blocklist" && !isAdd) {
        throw new Error("Cannot remove blocked sites while a focus session is active");
      }
      if (key === "whitelist") {
        throw new Error("Cannot change allowed sites while a focus session is active");
      }
    }

    const list = (await storageGet(key)) ?? [];
    if (isAdd) {
      if (list.some((entry) => entry.domain === domain)) {
        throw new Error(`Domain already in ${key}`);
      }
      if (list.length >= MAX_STORED_LIST_ENTRIES) {
        throw new Error(
          `This list holds at most ${MAX_STORED_LIST_ENTRIES} sites. Two browser rules are generated per site, so a longer list would stop blocking altogether. Remove a site first.`
        );
      }
      await storageSet(key, [...list, { id, domain }]);
    } else {
      await storageSet(
        key,
        list.filter((entry) => entry.domain !== domain && entry.id !== id)
      );
    }

    const action: PendingSyncAction = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type: `${isAdd ? "add" : "remove"}_${key}` as PendingSyncAction["type"],
      domain,
      timestamp: Date.now(),
    };
    await storageSet("pending_sync_actions", [
      ...((await storageGet("pending_sync_actions")) ?? []),
      action,
    ]);
  });

  await flushPendingSyncActions();
  return isAdd ? id : null;
}

export async function takeSyncError(): Promise<string | null> {
  return withLock(async () => {
    const message = await storageGet("sync_error");
    if (message) {
      await storageSet("sync_error", null);
    }
    return message ?? null;
  });
}

// ── Desktop policy mirror ────────────────────────────────────────────────────

export interface NativePolicy {
  active?: boolean;
  mode?: "blocklist" | "lockdown" | null;
  blocklist?: string[];
  whitelist?: string[];
  expires_at?: string | null;
  error?: string;
}

function mirrorSession(
  session: ActiveSessionRecord | null | undefined
): DesktopMirrorActiveSessionRecord | null {
  // A stray or corrupt record (an old schema, a half-written value) must read as
  // "not a mirror" instead of throwing: every reconcile pass calls this, so a
  // throw here would take down the whole pass and leave Chrome unblocked.
  if (!session || typeof session !== "object") return null;
  return session.kind === "desktop_mirror" ? session : null;
}

/** True once a mirror's keep-alive lease has run out; the desktop may be gone. */
function mirrorLeaseExpired(mirror: ActiveSessionRecord): boolean {
  const elapsed = Math.floor((Date.now() - new Date(mirror.started_at).getTime()) / 1000);
  return elapsed >= mirror.planned_duration_sec;
}

/**
 * A mirror's planned duration is a lease, not a deadline: every native-sync tick
 * rewrites it as "elapsed + grace". When it runs out the desktop app may simply
 * have been asleep (the worker does not run then either), so ask the service
 * before letting the lease take effect. A live policy renews the lease and the
 * expiry pass then finds nothing to do; an inactive policy clears the mirror;
 * only a silent native host leaves the lease expired, and then the mirror really
 * does expire, because the extension must not block Chrome forever on a session
 * it cannot verify.
 *
 * `force` is for the popup: a user looking at the extension must not be shown a
 * session the desktop app already ended, so that path verifies every time
 * instead of waiting for the lease to run out.
 */
export async function renewMirrorLeaseIfExpired(force = false): Promise<void> {
  // The decision is made under the lock so a session start or stop cannot slip
  // between the read and the query; the query itself runs outside it, because
  // the reconcile it triggers takes the lock.
  const shouldVerify = await withLock(async () => {
    const mirror = mirrorSession(await storageGet("active_session"));
    return Boolean(mirror && (force || mirrorLeaseExpired(mirror)));
  });
  if (!shouldVerify) return;
  await checkNativePolicy();
}

/**
 * A failed native query is "unknown", not "inactive": the service may be
 * restarting, or the machine may have just woken up and the named pipe is not
 * ready. Blocking is only lifted on a verified inactive answer, so a transient
 * failure extends the mirror's lease instead of unblocking Chrome behind the
 * user's back.
 *
 * The extension still must not block forever on a session it cannot verify, so
 * the extension is bounded: after `NATIVE_MIRROR_MAX_UNVERIFIED_SEC` of
 * consecutive failures the lease is allowed to run out.
 */
async function keepMirrorBlockingThroughNativeFailure(): Promise<void> {
  await withLock(async () => {
    const mirror = mirrorSession(await storageGet("active_session"));
    if (!mirror) return;

    const now = Date.now();
    const unverifiedSince = await storageGet("mirror_unverified_since");
    const startedAt = typeof unverifiedSince === "number" ? unverifiedSince : now;
    const boundMs = NATIVE_MIRROR_MAX_UNVERIFIED_SEC * 1000;
    if (now - startedAt >= boundMs) return;

    await setIfChanged("mirror_unverified_since", startedAt);
    const elapsed = Math.max(0, Math.floor((now - new Date(mirror.started_at).getTime()) / 1000));
    // The extension must never reach past the bound: extending by a full grace
    // window on the last tick would keep Chrome blocked for nearly twice as long
    // as documented.
    const extendableSec = Math.max(0, Math.ceil((startedAt + boundMs - now) / 1000));
    await storageSet("active_session", {
      ...mirror,
      planned_duration_sec:
        elapsed + Math.min(NATIVE_MIRROR_REFRESH_GRACE_SEC, extendableSec),
    });
    await runApplyBlockingStateUnlocked();
  });
}

function sameDomains(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((domain, index) => domain === b[index]);
}

/**
 * `planned_duration_sec` is measured from `started_at`, so a refresh has to
 * restate it as "elapsed so far + remaining". Returning the remaining alone
 * would make an old mirror look already expired.
 */
export function mirrorPlannedDuration(policy: NativePolicy, startedAtMs: number): number {
  const elapsed = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
  const endsAt = policy.expires_at ? Date.parse(policy.expires_at) : Number.NaN;
  if (Number.isFinite(endsAt)) {
    const remaining = Math.max(1, Math.ceil((endsAt - Date.now()) / 1000));
    return elapsed + remaining;
  }
  return elapsed + NATIVE_MIRROR_REFRESH_GRACE_SEC;
}

function mirrorFromPolicy(policy: NativePolicy): DesktopMirrorActiveSessionRecord {
  const startedAt = new Date();
  return {
    kind: "desktop_mirror",
    id: `desktop-mirror-${startedAt.getTime()}`,
    preset_id: null,
    mode: policy.mode === "lockdown" ? "lockdown" : "blocklist",
    started_at: startedAt.toISOString(),
    planned_duration_sec: mirrorPlannedDuration(policy, startedAt.getTime()),
    status: "active",
    blocklist_snapshot: policy.blocklist ?? [],
    whitelist_snapshot: policy.whitelist ?? [],
    ended_at: null,
    ends_at: policy.expires_at ?? null,
  };
}

/**
 * Reconcile one desktop policy snapshot into the extension's session slot.
 *
 * The desktop service is the enforcement authority, so an active desktop
 * policy replaces whatever holds the slot — a popup-started session or a live
 * schedule window. Those are archived honestly instead of being overwritten in
 * place, and the schedule resumes on its own once the mirror is cleared. A
 * mirror is cleared as soon as the desktop policy goes inactive, which is what
 * keeps Chrome from staying blocked after the desktop session ends.
 *
 * The whole reconcile runs in one lock acquisition: the read that decides
 * "already up to date" must be the same read that is acted on, otherwise two
 * ticks could both see stale data and drop a real policy change.
 */
export async function syncNativePolicy(policy: NativePolicy): Promise<void> {
  await withLock(async () => {
    const current = await storageGet("active_session");
    const mirror = mirrorSession(current);
    // A verified answer arrived, so any past failure streak is over.
    await setIfChanged("mirror_unverified_since", null);

    // Issue #68/#69: the desktop snapshot is authoritative for the popup's
    // list keys, in and out of a session. A queued local edit has not reached
    // the service yet, so let it win until it is acknowledged — otherwise a
    // push would silently erase the user's last action.
    const pending = (await storageGet("pending_sync_actions")) ?? [];
    if (pending.length === 0 && Array.isArray(policy.blocklist) && Array.isArray(policy.whitelist)) {
      const desktopBlocklist = policy.blocklist;
      const desktopWhitelist = policy.whitelist;

      if (
        desktopBlocklist.length > MAX_STORED_LIST_ENTRIES ||
        desktopWhitelist.length > MAX_STORED_LIST_ENTRIES
      ) {
        console.error(
          `[FocusBlocker] Refusing oversized desktop list sync (blocklist=${desktopBlocklist.length}, whitelist=${desktopWhitelist.length}, limit=${MAX_STORED_LIST_ENTRIES})`
        );
      } else {
        // Convert string[] → {id, domain}[] using a stable hash-based id so the
        // same domain always maps to the same id (avoids spurious storage churn).
        const domainId = (domain: string): number => {
          let h = 0x811c9dc5;
          for (let i = 0; i < domain.length; i++) {
            h ^= domain.charCodeAt(i);
            h = (h * 0x01000193) >>> 0;
          }
          return h === 0 ? 1 : h; // 0 is falsy; avoid it
        };
        const toEntries = (domains: string[]) =>
          domains.map((d) => ({ id: domainId(d), domain: d }));

        // Only write if the lists actually changed to avoid spurious storage events.
        const currentBlocklist: { id: number; domain: string }[] =
          (await storageGet("blocklist")) ?? [];
        const currentWhitelist: { id: number; domain: string }[] =
          (await storageGet("whitelist")) ?? [];
        const currentBDomains = currentBlocklist.map((e) => e.domain).sort();
        const currentWDomains = currentWhitelist.map((e) => e.domain).sort();
        const desktopBSorted = desktopBlocklist.slice().sort();
        const desktopWSorted = desktopWhitelist.slice().sort();
        if (
          JSON.stringify(currentBDomains) !== JSON.stringify(desktopBSorted) ||
          JSON.stringify(currentWDomains) !== JSON.stringify(desktopWSorted)
        ) {
          await storageSet("blocklist", toEntries(desktopBlocklist));
          await storageSet("whitelist", toEntries(desktopWhitelist));
        }
      }
    }

    if (!policy.active || !policy.mode) {
      if (!mirror) return;
      await clearMirror();
      await runApplyBlockingStateUnlocked();
      return;
    }

    const blocklist = Array.isArray(policy.blocklist) ? policy.blocklist : [];
    const whitelist = Array.isArray(policy.whitelist) ? policy.whitelist : [];
    if (blocklist.length > MAX_STORED_LIST_ENTRIES || whitelist.length > MAX_STORED_LIST_ENTRIES) {
      console.error(
        `[FocusBlocker] Refusing oversized desktop session snapshot (blocklist=${blocklist.length}, whitelist=${whitelist.length}, limit=${MAX_STORED_LIST_ENTRIES})`
      );
      return;
    }

    const allowDomains = (await getActiveTemporaryAllows()).map((entry) => entry.domain);

    if (mirror) {
      const planned = mirrorPlannedDuration(policy, Date.parse(mirror.started_at));
      const endsAt = policy.expires_at ?? null;
      const elapsed = Math.max(
        0,
        Math.floor((Date.now() - new Date(mirror.started_at).getTime()) / 1000)
      );
      // A lease is renewed with the same "elapsed + grace" value every tick, so
      // strict equality would rewrite the record and trigger a storage-driven
      // reconcile every single minute. Anything more than half a grace window
      // ahead is fresh enough to leave alone.
      const leaseIsFresh =
        mirror.planned_duration_sec - elapsed > NATIVE_MIRROR_REFRESH_GRACE_SEC / 2;
      const unchanged =
        mirror.mode === policy.mode &&
        (mirror.planned_duration_sec === planned || leaseIsFresh) &&
        (mirror.ends_at ?? null) === endsAt &&
        sameDomains(mirror.blocklist_snapshot, blocklist) &&
        sameDomains(mirror.whitelist_snapshot, whitelist);
      if (unchanged) return;
      const refreshed: DesktopMirrorActiveSessionRecord = {
        ...mirror,
        kind: "desktop_mirror",
        mode: policy.mode === "lockdown" ? "lockdown" : "blocklist",
        planned_duration_sec: planned,
        blocklist_snapshot: blocklist,
        whitelist_snapshot: whitelist,
        ends_at: endsAt,
      };
      const rules = buildRulesForSession(refreshed.mode, blocklist, whitelist, allowDomains);
      try {
        await installAndVerifyRules(rules);
      } catch (error) {
        console.error(
          "[FocusBlocker] Failed to install rules for refreshed desktop session:",
          error
        );
        return;
      }
      await storageSet("active_session", refreshed);
      await runApplyBlockingStateUnlocked();
      return;
    }

    const nextMirror = mirrorFromPolicy(policy);
    const rules = buildRulesForSession(nextMirror.mode, blocklist, whitelist, allowDomains);
    try {
      await installAndVerifyRules(rules);
    } catch (error) {
      if (!current) {
        await clearAllRules().catch(() => undefined);
      }
      console.error("[FocusBlocker] Failed to install rules for desktop session:", error);
      return;
    }

    if (current) {
      // A popup session or a schedule window loses to the desktop policy, but it
      // is archived honestly instead of being overwritten in place.
      await finalizeActiveSession("stopped");
    }
    // A challenge can be pending with nothing in the slot yet. It belongs to an
    // extension session that will never start now, so it must not outlive the
    // switch to the desktop session either.
    await setIfChanged("active_challenge", null);
    await storageSet("active_session", nextMirror);
    await runApplyBlockingStateUnlocked();
  });
}

/**
 * Applies one answered policy. The one-shot query and the live channel below
 * both go through here, so a policy can only ever be read one way.
 */
async function applyNativePolicyAnswer(policy: NativePolicy | null): Promise<boolean> {
  const rawAny = policy as Record<string, unknown> | null;
  const hasError =
    !policy ||
    Boolean(policy.error) ||
    Boolean(rawAny?.message) ||
    rawAny?.type === "err";

  if (hasError) {
    await keepMirrorBlockingThroughNativeFailure();
    return false;
  }

  await syncNativePolicy(policy);
  return true;
}

export async function checkNativePolicy(): Promise<boolean> {
  if (typeof chrome === "undefined" || !chrome.runtime?.sendNativeMessage) {
    return false;
  }
  const policy = await new Promise<NativePolicy | null>((resolve) => {
    let resolved = false;
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve(null);
      }
    }, 6000);

    try {
      chrome.runtime.sendNativeMessage(
        NATIVE_HOST_NAME,
        { type: "get-active-policy" },
        (response: NativePolicy) => {
          const lastError = chrome.runtime.lastError;
          if (resolved) return;
          resolved = true;
          clearTimeout(timer);
          if (lastError || !response) {
            resolve(null);
            return;
          }
          resolve(response);
        }
      );
    } catch {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(null);
    }
  });

  // A failed query means "unknown", not "inactive". Extending the mirror's
  // lease keeps blocking through a transient IPC failure, bounded so a service
  // that is really gone cannot hold Chrome hostage.
  return applyNativePolicyAnswer(policy);
}

// ── Live policy channel ────────────────────────────────────────────────────────
//
// `sendNativeMessage` spawns a host process per question, and the worker can
// only afford to ask on the one-minute alarm. That left a window of up to a
// minute after the desktop app started a session where Chrome was still
// unblocked — exactly when the user opens the site to check.
//
// A long-lived `connectNative` port keeps one host process alive (Chrome also
// keeps the worker alive while it is open) and the host pushes every policy
// change it observes, so a session start reaches the rules engine in about a
// second. The alarm stays as the fallback for a host that is not installed.
const NATIVE_PUSH_INTERVAL_MS = 1000;
const NATIVE_RECONNECT_DELAY_MS = 15000;
const NATIVE_MAX_RECONNECT_DELAY_MS = 60000;

let nativePolicyPort: chrome.runtime.Port | null = null;
/**
 * A browser without the desktop app connected never succeeds, so retries back
 * off and only the first failure is logged instead of one line every tick.
 */
let nativePortFailures = 0;

/**
 * The host answers a one-shot request with the bare policy and a push with
 * `{type: "policy", policy}`. Both shapes carry the same object.
 */
export function policyFromNativeMessage(message: unknown): NativePolicy | null {
  if (!message || typeof message !== "object") return null;
  const record = message as Record<string, unknown>;
  if (record.type === "policy") {
    const policy = record.policy;
    return policy && typeof policy === "object" ? (policy as NativePolicy) : null;
  }
  if (
    typeof record.active === "boolean" ||
    typeof record.error === "string" ||
    record.type === "err"
  ) {
    return message as NativePolicy;
  }
  return null;
}

export function connectNativePolicyPort(): void {
  if (nativePolicyPort) return;
  if (typeof chrome === "undefined" || typeof chrome.runtime?.connectNative !== "function") {
    return;
  }

  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (error) {
    console.warn("[FocusBlocker] native policy channel unavailable:", error);
    return;
  }
  nativePolicyPort = port;

  port.onMessage.addListener((message: unknown) => {
    // A mutation reply and a policy push share this port. Settle an in-flight
    // write first so a push can never be mistaken for its acknowledgment.
    const serviceResponse = serviceResponseFromNativeMessage(message);
    if (serviceResponse) {
      settleNativeRequest(serviceResponse);
      return;
    }
    const policy = policyFromNativeMessage(message);
    if (!policy) return;
    nativePortFailures = 0;
    void applyNativePolicyAnswer(policy).catch((error: unknown) => {
      console.error("[FocusBlocker] pushed policy failed to apply:", error);
    });
  });

  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message;
    settleNativeRequest(new Error("native service unavailable"));
    if (nativePolicyPort === port) nativePolicyPort = null;
    nativePortFailures += 1;
    if (nativePortFailures === 1) {
      console.warn("[FocusBlocker] native policy channel closed:", reason ?? "host exited");
    }
    // Chrome retires the worker soon after the port drops, so arrange a retry
    // instead of waiting for the next alarm tick.
    if (chrome.alarms?.create) {
      const delay = Math.min(
        NATIVE_RECONNECT_DELAY_MS * nativePortFailures,
        NATIVE_MAX_RECONNECT_DELAY_MS
      );
      chrome.alarms.create(ALARM_NATIVE_RECONNECT, { when: Date.now() + delay });
    }
  });

  try {
    port.postMessage({ type: "subscribe-policy", interval_ms: NATIVE_PUSH_INTERVAL_MS });
  } catch (error) {
    console.warn("[FocusBlocker] could not subscribe to the native policy channel:", error);
  }

  // A fresh connection is the moment offline edits become deliverable.
  void flushPendingSyncActions().catch((error: unknown) => {
    console.warn("[FocusBlocker] queued sync rejected:", error);
  });
}

/**
 * Asks over the live channel when there is one, so the periodic lease refresh
 * does not need to spawn a second host process, and falls back to the one-shot
 * query when the channel could not be opened.
 */
export async function refreshNativePolicy(): Promise<void> {
  if (nativePolicyPort) {
    try {
      nativePolicyPort.postMessage({ type: "get-active-policy" });
      return;
    } catch (error) {
      console.warn("[FocusBlocker] native policy channel send failed:", error);
      nativePolicyPort = null;
    }
  }
  await checkNativePolicy();
}

export function ensureSyncAlarm(): void {
  if (typeof chrome === "undefined" || !chrome.alarms?.get) return;
  chrome.alarms.get(ALARM_NATIVE_SYNC, (alarm) => {
    // Touch lastError so Chrome treats a missing alarm as handled, not unchecked.
    void chrome.runtime.lastError;
    if (!alarm) {
      chrome.alarms.create(ALARM_NATIVE_SYNC, { periodInMinutes: 1 });
    }
  });
}
