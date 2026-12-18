/**
 * Property-based tests for the extension side of session authority and two-way
 * sync (ADR 0001 + ADR 0002).
 *
 * The generated sequences are only things a person can actually do from the
 * popup: edit the blocklist or whitelist, do it while the desktop service is
 * down, start a 15–120 minute session, ask for a temporary allow, and try to
 * loosen a running session. Nothing here invents corrupt storage, negative
 * durations or impossible clock jumps.
 *
 * Sync properties drive the real worker over the chrome mock. Authority
 * properties use the same popup IPC path the UI uses, so a rule that only lives
 * in a component would fail here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { installChromeMock, type ChromeMockHandles, type FakeNativePort } from "./chrome-mock";
import type { ActiveSessionRecord, PendingSyncAction } from "../service-worker";

/** A small pool keeps edit sequences realistic and lets a model stay exact. */
const DOMAINS = ["alpha.example", "beta.example", "gamma.example", "delta.example"] as const;

type ListOp = {
  kind: "add_blocklist" | "remove_blocklist" | "add_whitelist" | "remove_whitelist";
  domain: string;
};

interface Model {
  blocklist: Set<string>;
  whitelist: Set<string>;
  queue: { type: PendingSyncAction["type"]; domain: string }[];
}

let mock: ChromeMockHandles;
let sw: typeof import("../service-worker");

beforeEach(async () => {
  vi.resetModules();
  mock = installChromeMock();
  sw = await import("../service-worker");
});

afterEach(() => {
  vi.useRealTimers();
});

function rawGet<T>(key: string): T | undefined {
  return mock.data.get(key) as T | undefined;
}

function rawSet(key: string, value: unknown): void {
  mock.data.set(key, value);
}

function domains(key: "blocklist" | "whitelist"): string[] {
  return (rawGet<{ id: number; domain: string }[]>(key) ?? []).map((entry) => entry.domain);
}

function queue(): PendingSyncAction[] {
  return rawGet<PendingSyncAction[]>("pending_sync_actions") ?? [];
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

function sortedQueue(actions: { type: string; domain: string }[]): string[] {
  return actions.map((action) => `${action.type}:${action.domain}`).sort();
}

/**
 * Forget everything a previous property run wrote. The dynamic-rule cache is
 * deliberately left alone: it belongs to the worker's rule engine, and clearing
 * storage behind it would make the next install look like a partial batch.
 */
function resetLocalState(): void {
  mock.data.clear();
  mock.createdAlarms.length = 0;
  mock.clearedAlarms.length = 0;
  lastEditAt = 0;
}

/**
 * People do not submit two list edits in the same millisecond. Spacing them
 * keeps the generated sequence on real click timing, including the worker's
 * millisecond-based row ids.
 */
let lastEditAt = 0;

async function paceEdit(): Promise<void> {
  const now = Date.now();
  if (now <= lastEditAt) {
    await new Promise((resolve) => setTimeout(resolve, lastEditAt - now + 1));
  }
  lastEditAt = Date.now();
}

/** Pull the native channel down, the way a stopped desktop service does. */
function goOffline(): FakeNativePort | null {
  const port = mock.nativePorts.at(-1) ?? null;
  port?.disconnect("native host has exited");
  return port;
}

function serviceRequests(port: FakeNativePort): Record<string, unknown>[] {
  return port.messages
    .filter(
      (message): message is Record<string, unknown> =>
        Boolean(message) && (message as Record<string, unknown>).type === "service-request"
    )
    .map((message) => (message as { request: Record<string, unknown> }).request);
}

/**
 * Answer every queued mutation in order, exactly like the native host would,
 * until the flush loop has nothing left. Yields a macrotask between requests so
 * the worker's own promise chain can post the next one.
 */
async function answerAll(port: FakeNativePort): Promise<void> {
  let answered = 0;
  let quietTurns = 0;
  for (let turn = 0; turn < 400; turn += 1) {
    const requests = serviceRequests(port);
    if (answered < requests.length) {
      answered += 1;
      quietTurns = 0;
      port.emitMessage({ status: "Ok", data: { kind: "unit", value: null } });
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (answered < serviceRequests(port).length) continue;
    quietTurns += 1;
    if (quietTurns >= 3) return;
  }
  throw new Error("the native queue never drained");
}

function applyToModel(model: Model, op: ListOp): boolean {
  const target = op.kind.endsWith("blocklist") ? "blocklist" : "whitelist";
  const isAdd = op.kind.startsWith("add_");
  const type = `${isAdd ? "add" : "remove"}_${target}` as PendingSyncAction["type"];
  if (isAdd) {
    if (model[target].has(op.domain)) return false;
    model[target].add(op.domain);
  } else {
    model[target].delete(op.domain);
  }
  model.queue.push({ type, domain: op.domain });
  return true;
}

type RuntimeReply = { ok: boolean; error?: string };

/**
 * Perform one list edit the way the popup does. A removal only exists in the
 * UI when the row is on screen, so it carries that row's id and a remove of an
 * absent row is skipped instead of being invented.
 */
async function emitListAction(op: ListOp): Promise<{ skipped: boolean; response: RuntimeReply }> {
  const key = op.kind.endsWith("blocklist") ? "blocklist" : "whitelist";
  const type = `list:${op.kind.replace("_", "-")}`;
  if (op.kind.startsWith("remove_")) {
    const entry = (rawGet<{ id: number; domain: string }[]>(key) ?? []).find(
      (candidate) => candidate.domain === op.domain
    );
    if (!entry) return { skipped: true, response: { ok: true } };
    await paceEdit();
    const response = (await mock.emitRuntimeMessage({
      type,
      id: entry.id,
      domain: op.domain,
    })) as RuntimeReply;
    return { skipped: false, response };
  }
  await paceEdit();
  const response = (await mock.emitRuntimeMessage({
    type,
    domain: op.domain,
  })) as RuntimeReply;
  return { skipped: false, response };
}

const listOps = fc.array(
  fc.record({
    kind: fc.constantFrom(
      "add_blocklist" as const,
      "remove_blocklist" as const,
      "add_whitelist" as const,
      "remove_whitelist" as const
    ),
    domain: fc.constantFrom(...DOMAINS),
  }),
  { maxLength: 6 }
);

describe("offline list edits converge without loosening a session", () => {
  it("keeps unsynced edits local, replays them in order, then accepts the desktop snapshot", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 4 }),
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 4 }),
        listOps,
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 4 }),
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 4 }),
        async (initialBlocklist, initialWhitelist, ops, desktopBlocklist, desktopWhitelist) => {
          resetLocalState();
          rawSet(
            "blocklist",
            initialBlocklist.map((domain, index) => ({ id: index + 1, domain }))
          );
          rawSet(
            "whitelist",
            initialWhitelist.map((domain, index) => ({ id: 100 + index, domain }))
          );

          goOffline();

          const model: Model = {
            blocklist: new Set(initialBlocklist),
            whitelist: new Set(initialWhitelist),
            queue: [],
          };

          for (const op of ops) {
            const { skipped, response } = await emitListAction(op);
            if (skipped) continue;
            const expected = applyToModel(model, op);
            expect(response.ok, `${op.kind} ${op.domain}: ${response.error ?? ""}`).toBe(expected);
          }

          // Local state is the optimistic result of every edit that succeeded.
          expect(sorted(domains("blocklist"))).toEqual(sorted(model.blocklist));
          expect(sorted(domains("whitelist"))).toEqual(sorted(model.whitelist));
          expect(sortedQueue(queue())).toEqual(sortedQueue(model.queue));

          // A desktop push must not erase an edit that has not been acknowledged.
          if (model.queue.length > 0) {
            await sw.syncNativePolicy({
              active: false,
              blocklist: [...desktopBlocklist],
              whitelist: [...desktopWhitelist],
            });
            expect(sorted(domains("blocklist"))).toEqual(sorted(model.blocklist));
            expect(sorted(domains("whitelist"))).toEqual(sorted(model.whitelist));
            expect(queue()).toHaveLength(model.queue.length);
          }

          // The desktop service comes back: every queued edit is replayed and
          // acknowledged, and the local lists stay exactly as the user left them.
          sw.connectNativePolicyPort();
          const port = mock.nativePorts.at(-1);
          if (!port) throw new Error("the native channel did not reopen");
          const flush = sw.flushPendingSyncActions();
          await answerAll(port);
          await flush;

          expect(queue()).toHaveLength(0);
          expect(sorted(domains("blocklist"))).toEqual(sorted(model.blocklist));
          expect(sorted(domains("whitelist"))).toEqual(sorted(model.whitelist));

          // With nothing pending, the desktop lists are the authority (LWW).
          await sw.syncNativePolicy({
            active: false,
            blocklist: [...desktopBlocklist],
            whitelist: [...desktopWhitelist],
          });
          expect(sorted(domains("blocklist"))).toEqual(sorted(desktopBlocklist));
          expect(sorted(domains("whitelist"))).toEqual(sorted(desktopWhitelist));
        }
      ),
      { numRuns: 24 }
    );
  }, 120_000);

  it("refuses every loosening edit while a session runs and allows it once the session ends", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("blocklist" as const, "lockdown" as const),
        fc.integer({ min: 15, max: 120 }),
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 3 }),
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 3 }),
        listOps,
        async (mode, minutes, initialBlocklist, initialWhitelist, ops) => {
          resetLocalState();
          rawSet(
            "blocklist",
            initialBlocklist.map((domain, index) => ({ id: index + 1, domain }))
          );
          rawSet(
            "whitelist",
            initialWhitelist.map((domain, index) => ({ id: 100 + index, domain }))
          );

          // Offline start: the desktop service is down, so every allowed edit
          // stays in the durable queue instead of waiting on the native host.
          goOffline();
          await sw.startSession(mode, minutes);

          const model: Model = {
            blocklist: new Set(initialBlocklist),
            whitelist: new Set(initialWhitelist),
            queue: [],
          };

          for (const op of ops) {
            const { skipped, response } = await emitListAction(op);
            if (skipped) continue;

            if (op.kind !== "add_blocklist") {
              expect(response.ok, `${op.kind} must be refused mid-session`).toBe(false);
              expect(response.error ?? "").toMatch(
                op.kind.endsWith("blocklist")
                  ? /Cannot remove blocked sites while a focus session is active/
                  : /Cannot change allowed sites while a focus session is active/
              );
              continue;
            }

            // Adding a block is a tightening edit, so the lock allows it.
            const expected = applyToModel(model, op);
            expect(response.ok, `${op.kind} ${op.domain}: ${response.error ?? ""}`).toBe(expected);
          }

          expect(sorted(domains("blocklist"))).toEqual(sorted(model.blocklist));
          expect(sorted(domains("whitelist"))).toEqual(sorted(model.whitelist));
          // Nothing that loosens the session may sit in the replay queue.
          expect(queue().every((action) => action.type === "add_blocklist")).toBe(true);
          expect(sortedQueue(queue())).toEqual(sortedQueue(model.queue));

          // The session ends (default challenge is off), and the same edits are
          // now ordinary edits.
          await sw.stopSession();
          expect(rawGet("active_session")).toBeNull();

          for (const op of ops) {
            const { skipped, response } = await emitListAction(op);
            if (skipped) continue;
            const expected = applyToModel(model, op);
            expect(response.ok, `${op.kind} ${op.domain}: ${response.error ?? ""}`).toBe(expected);
          }

          expect(sorted(domains("blocklist"))).toEqual(sorted(model.blocklist));
          expect(sorted(domains("whitelist"))).toEqual(sorted(model.whitelist));
        }
      ),
      { numRuns: 24 }
    );
  }, 120_000);
});

describe("temporary allow authority across popup sequences", () => {
  it("keeps the five-allow cap, the 30s wait ladder and session-bounded expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 24, 10, 0, 0));

    const validDuration = fc.oneof(
      fc.record({ unit: fc.constant("seconds" as const), value: fc.integer({ min: 1, max: 60 }) }),
      fc.record({ unit: fc.constant("minutes" as const), value: fc.integer({ min: 1, max: 60 }) }),
      fc.record({ unit: fc.constant("hours" as const), value: fc.integer({ min: 1, max: 24 }) })
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("blocklist" as const, "lockdown" as const),
        fc.integer({ min: 15, max: 120 }),
        fc.array(
          fc.record({
            early: fc.integer({ min: 0, max: 29 }),
            duration: validDuration,
          }),
          { minLength: 5, maxLength: 6 }
        ),
        async (mode, minutes, grants) => {
          resetLocalState();
          await sw.startSession(mode, minutes);
          const session = rawGet<ActiveSessionRecord>("active_session");
          if (!session) throw new Error("session did not start");
          const sessionEnd = Date.parse(session.started_at) + session.planned_duration_sec * 1000;

          for (let index = 0; index < grants.length; index += 1) {
            if (index === 5) {
              await expect(sw.prepareTemporaryAllow()).rejects.toThrow(/5 of 5 used/);
              break;
            }

            const prepared = await sw.prepareTemporaryAllow();
            expect(prepared.wait_sec).toBe(Math.min(150, 30 + 30 * index));
            expect(prepared.used_count).toBe(index);
            expect(prepared.remaining_count).toBe(5 - index);

            const early = Math.min(grants[index].early, prepared.wait_sec - 1);
            if (early > 0) {
              await vi.advanceTimersByTimeAsync(early * 1000);
              await expect(
                sw.addTemporaryAllow({
                  domain: "docs.example",
                  duration_value: 5,
                  duration_unit: "minutes",
                  reason: "read the docs",
                  attempt_id: prepared.attempt_id,
                })
              ).rejects.toThrow(/Wait \d+s more/);
            }
            await vi.advanceTimersByTimeAsync((prepared.wait_sec - early) * 1000);

            const invalid = [
              { value: 0, unit: "seconds" as const },
              { value: 61, unit: "seconds" as const },
              { value: 61, unit: "minutes" as const },
              { value: 25, unit: "hours" as const },
            ][index % 4];
            await expect(
              sw.addTemporaryAllow({
                domain: "docs.example",
                duration_value: invalid.value,
                duration_unit: invalid.unit,
                reason: "read the docs",
                attempt_id: prepared.attempt_id,
              })
            ).rejects.toThrow();
            await expect(
              sw.addTemporaryAllow({
                domain: "docs.example",
                duration_value: 5,
                duration_unit: "minutes",
                reason: "   ",
                attempt_id: prepared.attempt_id,
              })
            ).rejects.toThrow(/written reason/);

            const entry = await sw.addTemporaryAllow({
              domain: `site${index}.example`,
              duration_value: grants[index].duration.value,
              duration_unit: grants[index].duration.unit,
              reason: `needed for task ${index}`,
              attempt_id: prepared.attempt_id,
            });
            expect(entry.expires_at).toBeLessThanOrEqual(sessionEnd);

            const running = rawGet<ActiveSessionRecord>("active_session");
            expect(running?.temp_allow_count).toBe(index + 1);
          }

          // Five grants happened even though some allows may already have expired.
          const listed = await sw.listTemporaryAllows();
          expect(listed.length).toBeLessThanOrEqual(5);
          const now = Date.now();
          for (const entry of listed) {
            expect(entry.expires_at).toBeGreaterThan(now);
            expect(entry.expires_at).toBeLessThanOrEqual(sessionEnd);
          }
          await expect(sw.prepareTemporaryAllow()).rejects.toThrow(/5 of 5 used/);

          // Ending the session clears every allow, including ones still live.
          await vi.advanceTimersByTimeAsync(Math.max(1, sessionEnd - Date.now()) + 1000);
          await sw.expireSession();
          expect(rawGet("active_session")).toBeNull();
          expect(rawGet<unknown[]>("temporary_allowlist") ?? []).toEqual([]);
        }
      ),
      { numRuns: 12 }
    );
  }, 180_000);
});

describe("pure authority helpers", () => {
  it("never waits less than 30s, never more than 150s, and grows by 30s", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 500 }), (used) => {
        expect(sw.computeTemporaryAllowWaitSec(used)).toBe(Math.min(150, 30 + 30 * used));
        expect(sw.computeTemporaryAllowWaitSec(used + 1)).toBeGreaterThanOrEqual(
          sw.computeTemporaryAllowWaitSec(used)
        );
        expect(sw.computeTemporaryAllowWaitSec(used)).toBeLessThanOrEqual(150);
      }),
      { numRuns: 200 }
    );
  });

  it("accepts exactly the documented duration ranges", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60 }),
        fc.constantFrom("seconds" as const, "minutes" as const),
        fc.integer({ min: 1, max: 24 }),
        (value, unit, hours) => {
          expect(sw.validateTemporaryAllowDuration(value, unit)).toBe(
            unit === "seconds" ? value : value * 60
          );
          expect(sw.validateTemporaryAllowDuration(hours, "hours")).toBe(hours * 3600);
        }
      ),
      { numRuns: 100 }
    );

    expect(() => sw.validateTemporaryAllowDuration(0, "seconds")).toThrow(/at least 1/);
    expect(() => sw.validateTemporaryAllowDuration(61, "seconds")).toThrow(/between 1 and 60/);
    expect(() => sw.validateTemporaryAllowDuration(61, "minutes")).toThrow(/between 1 and 60/);
    expect(() => sw.validateTemporaryAllowDuration(25, "hours")).toThrow(/between 1 and 24/);
  });

  it("builds rules where a temporary allow outranks a whitelist entry, which outranks a block", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 4 }),
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 4 }),
        fc.uniqueArray(fc.constantFrom(...DOMAINS), { maxLength: 4 }),
        (blocklist, whitelist, temporaryAllows) => {
          const rules = sw.buildRules(blocklist, whitelist, temporaryAllows, "test-extension-id");
          const priorities = new Set(rules.map((rule) => rule.priority));
          for (const priority of priorities) {
            expect([1, 2, 3]).toContain(priority);
          }
          for (const rule of rules) {
            if (rule.action.type === chrome.declarativeNetRequest.RuleActionType.REDIRECT) {
              expect(rule.priority).toBe(1);
            } else {
              expect(rule.priority).toBeGreaterThanOrEqual(2);
            }
          }

          const lockdown = sw.buildLockdownRules(whitelist, temporaryAllows, "test-extension-id");
          // Lockdown always ends with the catch-all block plus the extension page.
          const catchAll = lockdown.find(
            (rule) =>
              rule.action.type === chrome.declarativeNetRequest.RuleActionType.REDIRECT &&
              rule.priority === 1
          );
          expect(catchAll).toBeTruthy();
          expect(
            lockdown.filter(
              (rule) => rule.action.type === chrome.declarativeNetRequest.RuleActionType.ALLOW
            ).length
          ).toBeGreaterThan(0);
        }
      ),
      { numRuns: 100 }
    );
  });
});
