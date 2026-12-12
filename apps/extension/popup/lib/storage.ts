/**
 * Typed chrome.storage.local adapter.
 * Mirrors the shape used by the desktop app's localStorage mock so that
 * all page components and IPC logic work identically.
 *
 * Stored-entity shapes live in ../../shared/storage-types so the background
 * worker and popup share one definition; this module provides the popup's
 * typed storage reader/writer and re-exports those types.
 */

import { ALL_DAYS, isDateKey, normalizeDays } from "@shared";
import {
  isMirrorSession,
  type ActiveChallenge,
  type ActiveSessionRecord,
  type ArchivedOutcome,
  type ArchivedSessionRecord,
  type ChallengeRecord,
  type DesktopMirrorActiveSessionRecord,
  type DomainListEntry,
  type ManualActiveSessionRecord,
  type PendingSyncAction,
  type PendingTempAllowAttempt,
  type Schedule,
  type ScheduleRecord,
  type ScheduledActiveSessionRecord,
  type SessionBase,
  type SessionChallengeSnapshot,
  type SessionMode,
  type SessionRecord,
  type SessionStatus,
  type SessionTemporaryAllowLog,
  type SettingsRecord,
  type StopPassRecord,
  type StorageData,
  type TemporaryAllowRecord,
} from "../../shared/storage-types";

export {
  isMirrorSession,
  type ActiveChallenge,
  type ActiveSessionRecord,
  type ArchivedOutcome,
  type ArchivedSessionRecord,
  type ChallengeRecord,
  type DesktopMirrorActiveSessionRecord,
  type DomainListEntry,
  type ManualActiveSessionRecord,
  type PendingSyncAction,
  type PendingTempAllowAttempt,
  type Schedule,
  type ScheduleRecord,
  type ScheduledActiveSessionRecord,
  type SessionBase,
  type SessionChallengeSnapshot,
  type SessionMode,
  type SessionRecord,
  type SessionStatus,
  type SessionTemporaryAllowLog,
  type SettingsRecord,
  type StopPassRecord,
  type StorageData,
  type TemporaryAllowRecord,
};

function normalizeSchedule(record: unknown): ScheduleRecord {
  const schedule = record as Partial<ScheduleRecord>;
  const days = Array.isArray(schedule.days_of_week) ? normalizeDays(schedule.days_of_week) : [];

  return {
    id: String(schedule.id ?? ""),
    start_time: String(schedule.start_time ?? ""),
    end_time: String(schedule.end_time ?? ""),
    mode: schedule.mode === "lockdown" ? "lockdown" : "blocklist",
    // Schedules saved before recurrence existed repeated every day.
    days_of_week: days.length > 0 ? days : ALL_DAYS,
    ends_on:
      typeof schedule.ends_on === "string" && isDateKey(schedule.ends_on)
        ? schedule.ends_on
        : null,
  };
}

const DEFAULTS: StorageData = {
  blocklist: [],
  whitelist: [],
  temporary_allowlist: [],
  schedules: [],
  active_session: null,
  history: [],
  schedule_suppressed_until: null,
  active_challenge: null,
  stop_pass: null,
  pending_temp_allow: null,
  mirror_unverified_since: null,
  pending_sync_actions: [],
  sync_error: null,
  settings: {
    auto_start: false,
    block_windows_services: false,
    stop_challenge: "none",
    stop_challenge_lockdown: true,
    stop_challenge_focus: false,
    challenge_countdown_duration: 30,
    challenge_countdown_breathing: false,
  },
};

function isValidActiveSessionCandidate(value: unknown): value is ActiveSessionRecord {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ActiveSessionRecord>;
  if (candidate.status !== "active") return false;
  if (candidate.kind === "manual") return true;
  if (candidate.kind === "scheduled") {
    return typeof candidate.scheduled_schedule_id === "string" && candidate.scheduled_schedule_id.length > 0;
  }
  if (candidate.kind === "desktop_mirror") {
    return candidate.ends_at === null || typeof candidate.ends_at === "string";
  }
  return false;
}

/** Get one key from chrome.storage.local with a typed default. */
export async function storageGet<K extends keyof StorageData>(
  key: K
): Promise<StorageData[K]> {
  const result = await chrome.storage.local.get(key);
  const val = result[key];

  if (key === "schedules" && Array.isArray(val)) {
    return val.map(normalizeSchedule) as StorageData[K];
  }

  // A terminal-status record in the active slot is a stray from a partial
  // write. The service worker owns migrating it into history on its next
  // apply; readers here just refuse to treat it as live.
  if (key === "active_session" && val !== undefined && val !== null) {
    if (!isValidActiveSessionCandidate(val)) {
      return null as StorageData[typeof key];
    }
    return { ...val, ended_at: null } as StorageData[typeof key];
  }

  return (val !== undefined ? val : DEFAULTS[key]) as StorageData[K];
}

/** Set one key in chrome.storage.local. */
export async function storageSet<K extends keyof StorageData>(
  key: K,
  value: StorageData[K]
): Promise<void> {
  await chrome.storage.local.set({ [key]: value });
}
