import type { Schedule, SessionMode } from "@shared";

export type { Schedule, SessionMode };
export type ScheduleRecord = Schedule;

/** Why an archived session finished. Expire completes; stop/supersede stop; schedule deletion cancels. */
export type ArchivedOutcome = "completed" | "stopped" | "cancelled";
export type SessionStatus = "active" | ArchivedOutcome;

export interface DomainListEntry {
  id: number;
  domain: string;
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

export interface SessionBase {
  id: string;
  preset_id: string | null;
  mode: SessionMode;
  started_at: string;
  planned_duration_sec: number;
  blocklist_snapshot: string[];
  whitelist_snapshot: string[];
  challenge_settings?: SessionChallengeSnapshot;
  temp_allow_count?: number;
  temporary_allows?: SessionTemporaryAllowLog[];
}

export interface ManualActiveSessionRecord extends SessionBase {
  kind: "manual";
  status: "active";
  ended_at: null;
}

export interface ScheduledActiveSessionRecord extends SessionBase {
  kind: "scheduled";
  status: "active";
  ended_at: null;
  scheduled_schedule_id: string;
}

export interface DesktopMirrorActiveSessionRecord extends SessionBase {
  kind: "desktop_mirror";
  status: "active";
  ended_at: null;
  /**
   * Mirrored desktop sessions only: the desktop session's real end time, or
   * null when it has none. `planned_duration_sec` cannot express "no end"
   * because it doubles as the expiry fallback for a dead mirror.
   */
  ends_at: string | null;
}

/**
 * A live session occupying the active slot. `ended_at` is always null while
 * a session is running; anything else in the slot is a stray from a partial
 * write and must be migrated.
 */
export type ActiveSessionRecord =
  | ManualActiveSessionRecord
  | ScheduledActiveSessionRecord
  | DesktopMirrorActiveSessionRecord;

/** A finished session, as stored in history. `ended_at` always recorded. */
export interface ArchivedSessionRecord extends SessionBase {
  kind?: ActiveSessionRecord["kind"];
  status: ArchivedOutcome;
  ended_at: string;
  scheduled_schedule_id?: string | null;
  ends_at?: string | null;
}

/** Any session record, live or archived. */
export type SessionRecord = ActiveSessionRecord | ArchivedSessionRecord;

/**
 * True for a session that mirrors a desktop session. The popup cannot end one:
 * the desktop app owns that session and its stop challenge.
 */
export function isMirrorSession(
  session: Pick<SessionRecord, "kind"> | null | undefined
): session is DesktopMirrorActiveSessionRecord {
  if (!session || typeof session !== "object") return false;
  return session.kind === "desktop_mirror";
}

export interface TemporaryAllowRecord {
  id: string;
  domain: string;
  reason?: string;
  created_at?: string;
  duration_sec?: number;
  expires_at: number;
}

export interface ActiveChallenge {
  id: string;
  session_id: string;
  type: string;
  status: "pending" | "passed";
  minted_at: number;
  expires_at: number;
  countdown_duration_sec?: number;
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

export interface StopPassRecord {
  token: string;
  session_id: string;
  challenge_id: string;
  issued_at: number;
  expires_at: number;
  used: boolean;
}

export interface PendingTempAllowAttempt {
  id: string;
  session_id: string;
  wait_sec: number;
  created_at: number;
  ready_at: number;
  expires_at: number;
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

export function shouldTriggerStopChallenge(
  mode: SessionMode,
  settings:
    | Pick<SettingsRecord, "stop_challenge" | "stop_challenge_lockdown" | "stop_challenge_focus">
    | null
    | undefined
): boolean {
  if (!settings || settings.stop_challenge === "none") return false;
  return (
    (mode === "lockdown" && Boolean(settings.stop_challenge_lockdown)) ||
    (mode === "blocklist" && Boolean(settings.stop_challenge_focus))
  );
}

/** A site-list edit that has not been acknowledged by the desktop service yet. */
export interface PendingSyncAction {
  id: string;
  type: "add_blocklist" | "remove_blocklist" | "add_whitelist" | "remove_whitelist";
  domain: string;
  timestamp: number;
}

export interface StorageData {
  blocklist: DomainListEntry[];
  whitelist: DomainListEntry[];
  temporary_allowlist: TemporaryAllowRecord[];
  schedules: ScheduleRecord[];
  active_session: ActiveSessionRecord | null;
  history: ArchivedSessionRecord[];
  schedule_suppressed_until: number | null;
  active_challenge: ActiveChallenge | null;
  stop_pass: StopPassRecord | null;
  pending_temp_allow: PendingTempAllowAttempt | null;
  /** Epoch ms of the first native-host failure while a mirror was live. */
  mirror_unverified_since: number | null;
  /** Durable two-way sync queue, replayed when the desktop service reconnects. */
  pending_sync_actions: PendingSyncAction[];
  /** Last service rejection, shown by the popup on its next open. */
  sync_error: string | null;
  settings: SettingsRecord;
}
