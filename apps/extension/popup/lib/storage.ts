/**
 * Typed chrome.storage.local adapter.
 * Mirrors the shape used by the desktop app's localStorage mock so that
 * all page components and IPC logic work identically.
 *
 * This module OWNS the stored-entity shapes; ipc.ts re-exports them so
 * components keep importing from one place.
 */

export type SessionMode = "blocklist" | "lockdown";
export type SessionStatus = "active" | "completed" | "stopped" | "cancelled";

export interface DomainListEntry {
  id: number;
  domain: string;
}

export interface ScheduleRecord {
  id: string;
  start_time: string;
  end_time: string;
  mode: SessionMode;
  /** JavaScript weekday numbers: Sunday = 0 through Saturday = 6. */
  days_of_week: number[];
  /** Local calendar date (`YYYY-MM-DD`) of the final occurrence, or never. */
  ends_on: string | null;
}

/**
 * A live session occupying the active slot. `ended_at` is always null while
 * a session is running; anything else in the slot is a stray from a partial
 * write and must be migrated (see the reader below).
 */
export interface ActiveSessionRecord extends SessionBase {
  status: "active";
  ended_at: null;
}

/** Why an archived session finished. Expire completes; stop/supersede stop; schedule deletion cancels. */
export type ArchivedOutcome = "completed" | "stopped" | "cancelled";

/** A finished session, as stored in history. `ended_at` always recorded. */
export interface ArchivedSessionRecord extends SessionBase {
  status: ArchivedOutcome;
  ended_at: string;
}

export interface SessionChallengeSnapshot {
  stop_challenge: string;
  stop_challenge_lockdown: boolean;
  stop_challenge_focus: boolean;
  challenge_countdown_duration: number;
  challenge_countdown_breathing: boolean;
}

export interface SessionTemporaryAllowLog {
  id: string;
  domain: string;
  reason: string;
  granted_at: string;
  duration_sec: number;
}

interface SessionBase {
  id: string;
  preset_id: string | null;
  mode: SessionMode;
  started_at: string;
  planned_duration_sec: number;
  blocklist_snapshot: string[];
  whitelist_snapshot: string[];
  scheduled_schedule_id?: string | null;
  /** Mirrored desktop sessions only: real end time, or null when it has none. */
  ends_at?: string | null;
  challenge_settings?: SessionChallengeSnapshot;
  temp_allow_count?: number;
  temporary_allows?: SessionTemporaryAllowLog[];
}

/** Session ids the service worker reserves for desktop-policy mirrors. */
export const NATIVE_MIRROR_ID_PREFIX = "service-sync-";

/**
 * True for a session that mirrors a desktop session. The popup cannot end one:
 * the desktop app owns that session and its stop challenge.
 */
export function isMirrorSession(session: Pick<SessionBase, "id"> | null | undefined): boolean {
  // Same tolerance as the worker: a corrupt record must not throw in the popup.
  if (!session || typeof session.id !== "string") return false;
  return session.id.startsWith(NATIVE_MIRROR_ID_PREFIX);
}

/** Any session record, live or archived. */
export type SessionRecord = ActiveSessionRecord | ArchivedSessionRecord;

export interface TemporaryAllowRecord {
  id: string;
  domain: string;
  reason?: string;
  created_at?: string;
  duration_sec?: number;
  expires_at: number;
}

export interface ChallengeRecord {
  id?: string;
  session_id?: string;
  type: string;
  status: "pending" | "passed";
  minted_at?: number;
  expires_at?: number;
  countdown_duration_sec?: number;
}

export interface SettingsRecord {
  auto_start: boolean;
  block_windows_services: boolean;
  stop_challenge: string;
  stop_challenge_lockdown: boolean;
  stop_challenge_focus: boolean;
  challenge_countdown_duration: number;
  challenge_countdown_breathing: boolean;
}

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

function normalizeSchedule(record: unknown): ScheduleRecord {
  const schedule = record as Partial<ScheduleRecord>;
  const days = Array.isArray(schedule.days_of_week)
    ? [...new Set(schedule.days_of_week.filter((day): day is number => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b)
    : [];

  return {
    id: String(schedule.id ?? ""),
    start_time: String(schedule.start_time ?? ""),
    end_time: String(schedule.end_time ?? ""),
    mode: schedule.mode === "lockdown" ? "lockdown" : "blocklist",
    // Schedules saved before recurrence existed repeated every day.
    days_of_week: days.length > 0 ? days : ALL_DAYS,
    ends_on: typeof schedule.ends_on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(schedule.ends_on)
      ? schedule.ends_on
      : null,
  };
}

export interface StorageData {
  blocklist: DomainListEntry[];
  whitelist: DomainListEntry[];
  temporary_allowlist: TemporaryAllowRecord[];
  schedules: ScheduleRecord[];
  active_session: ActiveSessionRecord | null;
  history: ArchivedSessionRecord[];
  schedule_suppressed_until: number | null;
  active_challenge: ChallengeRecord | null;
  /** Epoch ms of the first native-host failure while a mirror was live. */
  mirror_unverified_since: number | null;
  /** Durable two-way sync queue, replayed when the desktop service reconnects. */
  pending_sync_actions: {
    id: string;
    type: "add_blocklist" | "remove_blocklist" | "add_whitelist" | "remove_whitelist";
    domain: string;
    timestamp: number;
  }[];
  /** Last service rejection, shown by the popup on its next open. */
  sync_error: string | null;
  settings: SettingsRecord;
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
    const candidate = val as Partial<SessionRecord>;
    if (candidate.status !== "active") {
      return null as StorageData[typeof key];
    }
    return { ...(candidate as ActiveSessionRecord), ended_at: null } as StorageData[typeof key];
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
