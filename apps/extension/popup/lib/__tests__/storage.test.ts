/**
 * Popup-side reader guard: an archived record left in the active slot is
 * never surfaced as a live session (issue #17).
 */

import { beforeEach, describe, expect, it } from "vitest";
import { installChromeMock, type ChromeMockHandles } from "../../../background/__tests__/chrome-mock";
import {
  isMirrorSession,
  storageGet,
  storageSet,
  type ActiveSessionRecord,
  type ArchivedSessionRecord,
} from "../storage";

let mock: ChromeMockHandles;

beforeEach(() => {
  mock = installChromeMock();
});

function archivedRecord(status: "completed" | "stopped"): ArchivedSessionRecord {
  return {
    kind: "manual",
    id: "session-9",
    preset_id: null,
    mode: "blocklist",
    started_at: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    planned_duration_sec: 5 * 60,
    status,
    ended_at: new Date().toISOString(),
    blocklist_snapshot: ["news.com"],
    whitelist_snapshot: [],
  };
}

describe("storageGet active_session", () => {
  it.each(["completed", "stopped"] as const)(
    "refuses to treat a %s record in the active slot as live",
    async (status) => {
      mock.data.set("active_session", archivedRecord(status));
      await expect(storageGet("active_session")).resolves.toBeNull();
    }
  );

  it("returns the live record with the end time forced back to null", async () => {
    const record = { ...archivedRecord("completed"), status: "active" as const, ended_at: null };
    // A partial write leaked an end time into a live record; reader normalizes.
    mock.data.set("active_session", { ...record, ended_at: "2026-08-22T09:00:00.000Z" });

    const result = await storageGet("active_session");
    expect(result).not.toBeNull();
    expect(result?.status).toBe("active");
    expect(result?.ended_at).toBeNull();
  });

  it("falls back to null when nothing occupies the slot", async () => {
    await expect(storageGet("active_session")).resolves.toBeNull();
  });

  it("reads each discriminated ActiveSessionRecord kind and rejects missing or invalid kinds", async () => {
    const base = {
      id: "s1",
      preset_id: null,
      mode: "blocklist" as const,
      started_at: "2026-08-22T09:00:00.000Z",
      planned_duration_sec: 600,
      status: "active" as const,
      ended_at: null,
      blocklist_snapshot: [],
      whitelist_snapshot: [],
    };

    const manual: ActiveSessionRecord = { ...base, kind: "manual" };
    mock.data.set("active_session", manual);
    await expect(storageGet("active_session")).resolves.toEqual(manual);
    expect(isMirrorSession(manual)).toBe(false);

    const scheduled: ActiveSessionRecord = {
      ...base,
      kind: "scheduled",
      scheduled_schedule_id: "sched-1",
    };
    mock.data.set("active_session", scheduled);
    await expect(storageGet("active_session")).resolves.toEqual(scheduled);
    expect(isMirrorSession(scheduled)).toBe(false);

    const mirror: ActiveSessionRecord = {
      ...base,
      kind: "desktop_mirror",
      ends_at: "2026-08-22T09:30:00.000Z",
    };
    mock.data.set("active_session", mirror);
    await expect(storageGet("active_session")).resolves.toEqual(mirror);
    expect(isMirrorSession(mirror)).toBe(true);

    // Scheduled without a schedule id or legacy record without kind is rejected.
    mock.data.set("active_session", { ...base, kind: "scheduled" });
    await expect(storageGet("active_session")).resolves.toBeNull();

    mock.data.set("active_session", base);
    await expect(storageGet("active_session")).resolves.toBeNull();
  });
});

describe("storageGet and storageSet settings", () => {
  it("returns default settings with lockdown challenge true and focus challenge false", async () => {
    const settings = await storageGet("settings");
    expect(settings).toEqual({
      auto_start: false,
      block_windows_services: false,
      stop_challenge: "none",
      stop_challenge_lockdown: true,
      stop_challenge_focus: false,
      challenge_countdown_duration: 30,
      challenge_countdown_breathing: false,
    });
  });

  it("persists updated challenge scope settings", async () => {
    const current = await storageGet("settings");
    await storageSet("settings", {
      ...current,
      stop_challenge_lockdown: false,
      stop_challenge_focus: true,
    });

    const updated = await storageGet("settings");
    expect(updated.stop_challenge_lockdown).toBe(false);
    expect(updated.stop_challenge_focus).toBe(true);
  });
});
