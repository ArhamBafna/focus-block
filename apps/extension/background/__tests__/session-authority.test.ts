/**
 * Session authority tests (ADR 0002, Issue #93).
 *
 * Verifies that the background service worker owns and enforces:
 * - Challenge minting, verification, and single-use session-bound stop passes
 * - Rejection of tokenless/forged/replayed/expired stops
 * - 5-click title bypass preservation
 * - Temporary allow cap of 5, growing wait (30..150s), written reason, duration bounds
 * - Worker-only pruning of expired entries and full clearing on session end
 * - Refusal of mid-session challenge settings & loosening schedule mutations
 * - Popup IPC routing all mutations through runtime messages without direct storage writes
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installChromeMock, type ChromeMockHandles } from "./chrome-mock";
import type {
  ActiveChallenge,
  ActiveSessionRecord,
  ArchivedSessionRecord,
  Schedule,
  TemporaryAllowRecord,
} from "../service-worker";

let mock: ChromeMockHandles;
let sw: typeof import("../service-worker");
let ipc: (typeof import("../../popup/lib/ipc"))["ipc"];

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 7, 24, 10, 0, 0));
  mock = installChromeMock();
  sw = await import("../service-worker");
  ipc = (await import("../../popup/lib/ipc")).ipc;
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

async function grantTemporaryAllow(
  domain: string,
  reason: string,
  durationValue = 5,
  durationUnit: "seconds" | "minutes" | "hours" = "minutes"
): Promise<TemporaryAllowRecord> {
  const prep = await ipc.prepareTemporaryAllow();
  await vi.advanceTimersByTimeAsync(prep.wait_sec * 1000);
  return ipc.addTemporaryAllow(domain, durationValue, durationUnit, reason, prep.attempt_id);
}

describe("stop challenge and single-use pass (ADR 0002 clause 4)", () => {
  beforeEach(async () => {
    await ipc.updateSettings({
      auto_start: false,
      block_windows_services: false,
      stop_challenge: "countdown",
      stop_challenge_lockdown: true,
      stop_challenge_focus: true,
      challenge_countdown_duration: 30,
      challenge_countdown_breathing: false,
    });
  });

  it("rejects tokenless session:stop when the mode's challenge toggle is on", async () => {
    await ipc.startSession("lockdown", 25);

    const response = (await mock.emitRuntimeMessage({ type: "session:stop" })) as {
      ok: boolean;
      error?: string;
    };
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/pass is required/i);
    await expect(ipc.stopSession()).rejects.toThrow(/pass is required/i);

    const active = rawGet<ActiveSessionRecord>("active_session");
    expect(active?.status).toBe("active");
  });

  it("mints challenge in worker, verifies countdown, issues single-use pass, and rejects replay", async () => {
    await ipc.startSession("lockdown", 25);
    const session = rawGet<ActiveSessionRecord>("active_session")!;

    const challenge = await ipc.startChallenge();
    expect(challenge.type).toBe("countdown");
    expect(challenge.session_id).toBe(session.id);

    // Countdown not finished yet -> rejected
    await expect(ipc.verifyChallenge({ type: "countdown" })).rejects.toThrow(/not finished/i);

    // Advance past 30s countdown -> mints single-use pass bound to session
    await vi.advanceTimersByTimeAsync(30_000);
    const pass = await ipc.verifyChallenge({ type: "countdown" });
    expect(pass.session_id).toBe(session.id);
    expect(typeof pass.token).toBe("string");

    // Wrong token rejected
    await expect(ipc.stopSession("wrong-token")).rejects.toThrow(/pass is required/i);

    // Valid token stops session
    await expect(ipc.stopSession(pass.token)).resolves.toBeNull();
    expect(rawGet("active_session")).toBeNull();

    // Replaying the same pass token on a new session is rejected
    await ipc.startSession("lockdown", 25);
    await expect(ipc.stopSession(pass.token)).rejects.toThrow(/pass is required/i);
  });

  it("rejects a pass minted for an earlier session if a new session is running", async () => {
    await ipc.startSession("blocklist", 25);
    await ipc.startChallenge();
    await vi.advanceTimersByTimeAsync(30_000);
    const passA = await ipc.verifyChallenge({ type: "countdown" });

    // Suppose session A ends and session B starts
    await ipc.stopSession(passA.token);
    await ipc.startSession("blocklist", 25);

    await expect(ipc.stopSession(passA.token)).rejects.toThrow(/pass is required/i);
    expect(rawGet<ActiveSessionRecord>("active_session")?.status).toBe("active");
  });

  it("rejects an expired stop pass", async () => {
    await ipc.startSession("lockdown", 25);
    await ipc.startChallenge();
    await vi.advanceTimersByTimeAsync(30_000);
    const pass = await ipc.verifyChallenge({ type: "countdown" });

    // Advance past pass TTL (5 minutes)
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await expect(ipc.stopSession(pass.token)).rejects.toThrow(/pass is required/i);
  });

  it("preserves the deliberate 5-click title bypass path", async () => {
    await ipc.startSession("lockdown", 25);
    await ipc.startChallenge();

    // Fewer than 5 clicks rejected
    await expect(ipc.verifyChallenge({ type: "bypass", clicks: 4 })).rejects.toThrow(/bypass/i);

    // 5 clicks succeeds immediately and produces valid stop pass
    const pass = await ipc.verifyChallenge({ type: "bypass", clicks: 5 });
    await expect(ipc.stopSession(pass.token)).resolves.toBeNull();
    expect(rawGet("active_session")).toBeNull();
  });

  it("validates typing and reflection challenge proofs in the worker", async () => {
    await ipc.updateSettings({
      auto_start: false,
      block_windows_services: false,
      stop_challenge: "typing",
      stop_challenge_lockdown: true,
      stop_challenge_focus: false,
      challenge_countdown_duration: 30,
      challenge_countdown_breathing: false,
    });

    // Focus mode has challenge toggle off -> tokenless stop allowed
    await ipc.startSession("blocklist", 25);
    await expect(ipc.stopSession()).resolves.toBeNull();

    // Lockdown mode has typing challenge -> wrong text rejected, exact text accepted
    await ipc.startSession("lockdown", 25);
    const minted = await ipc.startChallenge();
    expect(minted.type).toBe("typing");
    await expect(ipc.verifyChallenge({ type: "typing", text: "nope" })).rejects.toThrow(/does not match/i);
    const pass = await ipc.verifyChallenge({ type: "typing", text: sw.TYPING_CHALLENGE_TEXT });
    await expect(ipc.stopSession(pass.token)).resolves.toBeNull();
  });

  it("resolves random challenge type in the worker and prevents re-rolling while pending", async () => {
    await ipc.updateSettings({
      auto_start: false,
      block_windows_services: false,
      stop_challenge: "random",
      stop_challenge_lockdown: true,
      stop_challenge_focus: true,
      challenge_countdown_duration: 30,
      challenge_countdown_breathing: false,
    });
    await ipc.startSession("lockdown", 25);

    const first = await ipc.startChallenge();
    expect(sw.CHALLENGE_TYPES).toContain(first.type as (typeof sw.CHALLENGE_TYPES)[number]);

    const second = await ipc.startChallenge();
    expect(second.id).toBe(first.id);
    expect(second.type).toBe(first.type);

    await ipc.cancelChallenge();
    expect(rawGet<ActiveChallenge | null>("active_challenge")).toBeNull();
  });
});

describe("temporary allows (ADR 0002 clause 7)", () => {
  it("requires an active session", async () => {
    await expect(ipc.prepareTemporaryAllow()).rejects.toThrow(/Start a focus session/i);
  });

  it("grows wait by 30s per allow up to 150s and enforces cap of 5 per session", async () => {
    await ipc.startSession("lockdown", 60);

    const expectedWaits = [30, 60, 90, 120, 150];
    for (let i = 0; i < expectedWaits.length; i += 1) {
      const prep = await ipc.prepareTemporaryAllow();
      expect(prep.wait_sec).toBe(expectedWaits[i]);
      expect(prep.used_count).toBe(i);
      expect(prep.max_count).toBe(5);

      // Trying to submit before wait finishes is refused
      await expect(
        ipc.addTemporaryAllow(`site${i}.com`, 5, "minutes", "Need docs", prep.attempt_id)
      ).rejects.toThrow(/Wait \d+s more/i);

      await vi.advanceTimersByTimeAsync(prep.wait_sec * 1000);
      await expect(
        ipc.addTemporaryAllow(`site${i}.com`, 5, "minutes", `Need docs #${i + 1}`, prep.attempt_id)
      ).resolves.toMatchObject({ domain: `site${i}.com`, reason: `Need docs #${i + 1}` });
    }

    // Even if an earlier temporary allow is removed, the 6th in the same session is refused
    const activeAllows = await ipc.listTemporaryAllows();
    await ipc.removeTemporaryAllow(activeAllows[0].id);

    await expect(ipc.prepareTemporaryAllow()).rejects.toThrow(/5 of 5 used/i);
  });

  it("resets the wait if prepare is called again (simulating popup close/reopen)", async () => {
    await ipc.startSession("lockdown", 60);

    const firstAttempt = await ipc.prepareTemporaryAllow();
    await vi.advanceTimersByTimeAsync(20_000);

    // Reopening popup calls prepare again -> old attempt invalidated, new 30s wait starts
    const secondAttempt = await ipc.prepareTemporaryAllow();
    expect(secondAttempt.attempt_id).not.toBe(firstAttempt.attempt_id);

    await vi.advanceTimersByTimeAsync(15_000);
    await expect(
      ipc.addTemporaryAllow("docs.com", 5, "minutes", "Need docs", firstAttempt.attempt_id)
    ).rejects.toThrow(/must be started and completed/i);
    await expect(
      ipc.addTemporaryAllow("docs.com", 5, "minutes", "Need docs", secondAttempt.attempt_id)
    ).rejects.toThrow(/Wait 15s more/i);

    await vi.advanceTimersByTimeAsync(15_000);
    await expect(
      ipc.addTemporaryAllow("docs.com", 5, "minutes", "Need docs", secondAttempt.attempt_id)
    ).resolves.toMatchObject({ domain: "docs.com" });
  });

  it("requires a non-empty written reason", async () => {
    await ipc.startSession("lockdown", 60);
    const prep = await ipc.prepareTemporaryAllow();
    await vi.advanceTimersByTimeAsync(prep.wait_sec * 1000);

    await expect(
      ipc.addTemporaryAllow("docs.com", 5, "minutes", "", prep.attempt_id)
    ).rejects.toThrow(/written reason/i);
    await expect(
      ipc.addTemporaryAllow("docs.com", 5, "minutes", "   \n  ", prep.attempt_id)
    ).rejects.toThrow(/written reason/i);
  });

  it("enforces duration bounds (1-60s, 1-60m, 1-24h) and clamps to session end", async () => {
    await ipc.startSession("lockdown", 20);
    const prep = await ipc.prepareTemporaryAllow();
    await vi.advanceTimersByTimeAsync(prep.wait_sec * 1000);

    await expect(
      ipc.addTemporaryAllow("docs.com", 0, "seconds", "check", prep.attempt_id)
    ).rejects.toThrow(/at least 1/i);
    await expect(
      ipc.addTemporaryAllow("docs.com", 61, "seconds", "check", prep.attempt_id)
    ).rejects.toThrow(/between 1 and 60/i);
    await expect(
      ipc.addTemporaryAllow("docs.com", 61, "minutes", "check", prep.attempt_id)
    ).rejects.toThrow(/between 1 and 60/i);
    await expect(
      ipc.addTemporaryAllow("docs.com", 25, "hours", "check", prep.attempt_id)
    ).rejects.toThrow(/between 1 and 24/i);

    // 24 hours requested during a 20m session clamps to session end
    const entry = await ipc.addTemporaryAllow("docs.com", 24, "hours", "long research", prep.attempt_id);
    const session = rawGet<ActiveSessionRecord>("active_session")!;
    const sessionEnd = Date.parse(session.started_at) + session.planned_duration_sec * 1000;
    expect(entry.expires_at).toBeLessThanOrEqual(sessionEnd);
  });

  it("prunes expired entries only in the worker and clears all temp allows when the session ends", async () => {
    await ipc.startSession("lockdown", 30);
    await grantTemporaryAllow("short.com", "quick lookup", 10, "seconds");
    await grantTemporaryAllow("longer.com", "longer task", 10, "minutes");

    // Advance 15 seconds so short.com expires
    await vi.advanceTimersByTimeAsync(15_000);
    const listed = await ipc.listTemporaryAllows();
    expect(listed.map((e) => e.domain)).toEqual(["longer.com"]);
    expect(rawGet<TemporaryAllowRecord[]>("temporary_allowlist")?.map((e) => e.domain)).toEqual([
      "longer.com",
    ]);

    // Stop session -> all remaining temporary allows are cleared and reasons recorded in history
    await ipc.stopSession();
    expect(rawGet<TemporaryAllowRecord[]>("temporary_allowlist")).toEqual([]);

    const history = rawGet<ArchivedSessionRecord[]>("history") ?? [];
    expect(history).toHaveLength(1);
    expect(history[0].temporary_allows).toHaveLength(2);
    expect(history[0].temporary_allows?.[0].reason).toBe("quick lookup");
    expect(history[0].temporary_allows?.[1].reason).toBe("longer task");
  });

  it("clears temporary allows when a session expires naturally", async () => {
    await ipc.startSession("blocklist", 10);
    await grantTemporaryAllow("news.com", "check update", 15, "minutes");
    expect(rawGet<TemporaryAllowRecord[]>("temporary_allowlist")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await sw.expireSession();

    expect(rawGet("active_session")).toBeNull();
    expect(rawGet<TemporaryAllowRecord[]>("temporary_allowlist")).toEqual([]);
  });

  it("removes two expired temporary allows without resurrecting either when worker pruning runs", async () => {
    await ipc.startSession("lockdown", 30);
    await grantTemporaryAllow("first.com", "check one", 10, "seconds");
    await grantTemporaryAllow("second.com", "check two", 15, "seconds");
    await grantTemporaryAllow("later.com", "still needed", 10, "minutes");

    await vi.advanceTimersByTimeAsync(20_000);

    mock.emitAlarm("focus_temp_allow_expiry");
    const [listedA, listedB] = await Promise.all([
      ipc.listTemporaryAllows(),
      ipc.listTemporaryAllows(),
    ]);
    await sw.requestReconcile();

    expect(listedA.map((e) => e.domain)).toEqual(["later.com"]);
    expect(listedB.map((e) => e.domain)).toEqual(["later.com"]);
    expect(
      rawGet<TemporaryAllowRecord[]>("temporary_allowlist")?.map((e) => e.domain)
    ).toEqual(["later.com"]);
    expect(
      mock.dnrRules.some(
        (rule) =>
          rule.condition?.urlFilter === "||first.com^" ||
          rule.condition?.urlFilter === "||second.com^"
      )
    ).toBe(false);

    const listedAfter = await ipc.listTemporaryAllows();
    expect(listedAfter.map((e) => e.domain)).toEqual(["later.com"]);
  });
});

describe("mid-session settings & schedule lock (ADR 0002 clauses 3 & 5)", () => {
  it("refuses challenge setting changes mid-session and allows them once stopped", async () => {
    await ipc.updateSettings({
      auto_start: false,
      block_windows_services: false,
      stop_challenge: "countdown",
      stop_challenge_lockdown: true,
      stop_challenge_focus: false,
      challenge_countdown_duration: 60,
      challenge_countdown_breathing: false,
    });

    await ipc.startSession("lockdown", 25);

    await expect(
      ipc.updateSettings({
        auto_start: false,
        block_windows_services: false,
        stop_challenge: "none",
        stop_challenge_lockdown: true,
        stop_challenge_focus: false,
        challenge_countdown_duration: 60,
        challenge_countdown_breathing: false,
      })
    ).rejects.toThrow(/while a focus session is active/i);

    await expect(
      ipc.updateSettings({
        auto_start: false,
        block_windows_services: false,
        stop_challenge: "countdown",
        stop_challenge_lockdown: false,
        stop_challenge_focus: false,
        challenge_countdown_duration: 60,
        challenge_countdown_breathing: false,
      })
    ).rejects.toThrow(/while a focus session is active/i);

    await expect(
      ipc.updateSettings({
        auto_start: false,
        block_windows_services: false,
        stop_challenge: "countdown",
        stop_challenge_lockdown: true,
        stop_challenge_focus: false,
        challenge_countdown_duration: 15,
        challenge_countdown_breathing: false,
      })
    ).rejects.toThrow(/while a focus session is active/i);

    // Complete challenge to stop session
    await ipc.startChallenge();
    await vi.advanceTimersByTimeAsync(60_000);
    const pass = await ipc.verifyChallenge({ type: "countdown" });
    await ipc.stopSession(pass.token);

    // Idle again -> settings update succeeds
    await expect(
      ipc.updateSettings({
        auto_start: false,
        block_windows_services: false,
        stop_challenge: "none",
        stop_challenge_lockdown: true,
        stop_challenge_focus: false,
        challenge_countdown_duration: 30,
        challenge_countdown_breathing: false,
      })
    ).resolves.toBeNull();
  });

  it("refuses editing or deleting the schedule driving an active session", async () => {
    const sched: Schedule = await ipc.createSchedule("09:00", "12:00", "lockdown", [0, 1, 2, 3, 4, 5, 6]);
    const active = rawGet<ActiveSessionRecord>("active_session");
    expect(active?.kind).toBe("scheduled");
    expect(active?.kind === "scheduled" ? active.scheduled_schedule_id : null).toBe(sched.id);

    await expect(
      ipc.updateSchedule(sched.id, "09:00", "10:05", "blocklist", [0, 1, 2, 3, 4, 5, 6], null)
    ).rejects.toThrow(/while its session is active/i);

    await expect(ipc.deleteSchedule(sched.id)).rejects.toThrow(/while its session is active/i);

    // Once stopped, schedule can be edited or deleted even during stop suppression
    await ipc.stopSession();
    await expect(ipc.deleteSchedule(sched.id)).resolves.toBeNull();
  });

  it("refuses creating an immediately active schedule while a manual session is running", async () => {
    await ipc.startSession("lockdown", 60);

    await expect(
      ipc.createSchedule("09:00", "12:00", "blocklist", [0, 1, 2, 3, 4, 5, 6])
    ).rejects.toThrow(/while a focus session is running/i);
  });

  it("refuses creating or moving a future schedule that starts before the active session ends", async () => {
    await ipc.startSession("lockdown", 60); // 10:00 -> 11:00

    // Starts in the future (10:30) before the 11:00 session end -> refused
    await expect(
      ipc.createSchedule("10:30", "11:30", "blocklist", [0, 1, 2, 3, 4, 5, 6])
    ).rejects.toThrow(/overlaps/i);

    // Starts exactly at the 11:00 session end -> allowed
    const later = await ipc.createSchedule("11:00", "12:00", "blocklist", [0, 1, 2, 3, 4, 5, 6]);

    // Moving it back to overlap (10:30) -> refused
    await expect(
      ipc.updateSchedule(later.id, "10:30", "11:30", "blocklist", [0, 1, 2, 3, 4, 5, 6], null)
    ).rejects.toThrow(/active focus session/i);
  });
});

describe("popup never writes chrome.storage.local directly", () => {
  it("routes all mutations through runtime.sendMessage", async () => {
    const setSpy = vi.spyOn(chrome.storage.local, "set");
    const sendSpy = vi.spyOn(chrome.runtime, "sendMessage");

    await ipc.updateSettings({
      auto_start: false,
      block_windows_services: false,
      stop_challenge: "none",
      stop_challenge_lockdown: true,
      stop_challenge_focus: false,
      challenge_countdown_duration: 30,
      challenge_countdown_breathing: false,
    });
    const sched = await ipc.createSchedule("14:00", "15:00", "blocklist", [1]);
    await ipc.updateSchedule(sched.id, "14:00", "15:30", "blocklist", [1], null);
    await ipc.deleteSchedule(sched.id);
    await ipc.startSession("blocklist", 25);
    await grantTemporaryAllow("docs.com", "work", 5, "minutes");
    await ipc.listTemporaryAllows();
    await ipc.stopSession();
    await ipc.clearHistory();

    expect(setSpy).toHaveBeenCalled();
    expect(sendSpy.mock.calls.length).toBeGreaterThanOrEqual(10);
    // Every storage write must occur after at least one runtime.sendMessage dispatch,
    // never before any message (which would indicate a direct popup storage write).
    expect(Math.min(...setSpy.mock.invocationCallOrder)).toBeGreaterThan(
      Math.min(...sendSpy.mock.invocationCallOrder)
    );
    const messageTypes = sendSpy.mock.calls.map((call) => (call[0] as { type?: string }).type);
    expect(messageTypes).toEqual(
      expect.arrayContaining([
        "settings:update",
        "schedule:create",
        "schedule:update",
        "schedule:delete",
        "session:start",
        "tempAllow:prepare",
        "tempAllow:add",
        "tempAllow:list",
        "session:stop",
        "history:clear",
      ])
    );
  });
});
