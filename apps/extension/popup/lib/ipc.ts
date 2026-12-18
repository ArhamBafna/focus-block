/**
 * Extension IPC layer.
 *
 * Drop-in replacement for the desktop's ipc.ts. All method signatures are
 * identical so page components import this without any changes.
 *
 * Instead of Tauri invoke / localStorage mock, this reads and writes
 * chrome.storage.local and notifies the service worker of changes via storage
 * events (the service worker listens to chrome.storage.onChanged).
 */

import {
  ALL_DAYS,
  normalizeDomain,
  type SessionMode,
} from "@shared";
import {
  storageGet,
  type ActiveSessionRecord,
  type ScheduleRecord,
  type SessionRecord,
  type TemporaryAllowRecord,
  type SettingsRecord,
} from "./storage";

export { isMirrorSession } from "./storage";
export { isValidStoredDomain, normalizeDomain, type SessionMode } from "@shared";
export { shouldTriggerStopChallenge } from "../../shared/storage-types";

// ── Types ────────────────────────────────────────────────────────────────────
//
// Stored-entity shapes are owned by ../../shared/storage-types (re-exported by
// ./storage) and exposed here under the names components already import.

export const APP_VERSION = "0.2.0";

export type SessionStatus = "active" | "completed" | "stopped";

export type Session = SessionRecord;
export type TemporaryAllowEntry = TemporaryAllowRecord;
export type AppSettings = SettingsRecord;
export interface Schedule extends ScheduleRecord {}

export interface ActiveSessionView {
  session: ActiveSessionRecord;
  elapsed_sec: number;
  remaining_sec: number | null;
}

export interface ActiveChallengeView {
  id?: string;
  session_id?: string;
  type: string;
  status: "pending" | "passed";
  minted_at?: number;
  expires_at?: number;
  countdown_duration_sec?: number;
}

export type TemporaryAllowUnit = "seconds" | "minutes" | "hours";

export interface TemporaryAllowPrepareResult {
  attempt_id: string;
  wait_sec: number;
  ready_at: number;
  used_count: number;
  max_count: number;
  remaining_count: number;
}

export type ChallengeProof =
  | { type: "countdown" }
  | { type: "typing"; text: string }
  | { type: "pattern"; sequence: number[] }
  | { type: "math"; answers: { a: number; b: number; op: "mul" | "sub"; answer: number }[] }
  | { type: "reflection"; text: string }
  | { type: "bypass"; clicks: number };

export interface StopPassView {
  token: string;
  session_id: string;
  expires_at: number;
}

export interface DomainEntry {
  id: number;
  domain: string;
}

export interface ServiceHealth {
  running: boolean;
  version: string;
}

export interface ServiceStatus {
  health: ServiceHealth;
  active_session: ActiveSessionView | null;
  active_challenge: ActiveChallengeView | null;
}

// ── Background channel ───────────────────────────────────────────────────────
//
// Session lifecycle mutations run in the service worker under its mutation
// lock. Sending them as messages means rapid clicks and expiry alarms
// serialize instead of racing read-modify-write updates on chrome.storage.

interface BackgroundResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

export type BridgeFailureKind = "app" | "unavailable";

export interface BridgeFailure {
  kind: BridgeFailureKind;
  message: string;
}

export type BridgeEnvelope<T> = { ok: true; data: T } | ({ ok: false } & BridgeFailure);

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sendToBackground<T>(message: Record<string, unknown>): Promise<BridgeEnvelope<T>> {
  return new Promise((resolve) => {
    let resolved = false;
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({
          ok: false,
          kind: "unavailable",
          message: "Background service timed out",
        });
      }
    }, 8000);

    try {
      chrome.runtime.sendMessage(message, (response: BackgroundResponse | undefined) => {
        const lastError = chrome.runtime.lastError;
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        if (lastError) {
          resolve({
            ok: false,
            kind: "unavailable",
            message: lastError.message ?? "Background service unreachable",
          });
          return;
        }
        if (!response || typeof response !== "object" || typeof response.ok !== "boolean") {
          resolve({ ok: false, kind: "unavailable", message: "Background service did not respond" });
          return;
        }
        if (!response.ok) {
          const failure: BridgeFailure = {
            kind: "app",
            message: response.error ?? "Unknown background error",
          };
          resolve({ ok: false, ...failure });
          return;
        }
        resolve({ ok: true, data: response.result as T });
      });
    } catch (error) {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve({ ok: false, kind: "unavailable", message: errorMessage(error) });
    }
  });
}

/** Turn an envelope into a plain promise; the error carries its kind. */
function unwrap<T>(envelope: BridgeEnvelope<T>): Promise<T> {
  if (envelope.ok) return Promise.resolve(envelope.data);
  const error = new Error(envelope.message) as Error & { kind?: BridgeFailureKind };
  error.kind = envelope.kind;
  return Promise.reject(error);
}

// ── IPC implementation ───────────────────────────────────────────────────────

/**
 * One live session as the UI sees it. A mirrored desktop session's stored
 * duration is only a keep-alive lease, so its deadline comes from `ends_at`
 * (null meaning "no planned end") instead of `planned_duration_sec`.
 */
function describeActiveSession(session: ActiveSessionRecord): ActiveSessionView {
  const elapsed_sec = Math.floor((Date.now() - new Date(session.started_at).getTime()) / 1000);
  if (session.kind === "desktop_mirror") {
    const endsAt = session.ends_at ? Date.parse(session.ends_at) : Number.NaN;
    return {
      session,
      elapsed_sec,
      remaining_sec: Number.isFinite(endsAt)
        ? Math.max(0, Math.ceil((endsAt - Date.now()) / 1000))
        : null,
    };
  }
  return {
    session,
    elapsed_sec,
    remaining_sec: Math.max(0, session.planned_duration_sec - elapsed_sec),
  };
}

export const ipc = {
  // Health / status ──────────────────────────────────────────────────────────

  ping: async (): Promise<null> => null,

  getHealth: async (): Promise<ServiceHealth> => ({
    running: true,
    version: chrome.runtime.getManifest().version,
  }),

  getStatus: async (): Promise<ServiceStatus> => {
    // Let the service worker finalize any due session under its mutation lock
    // before reading; if it cannot be reached, degrade to a read-only view.
    await sendToBackground<null>({ type: "session:expire" });

    const activeSession = await storageGet("active_session");
    const activeChallenge = await storageGet("active_challenge");

    return {
      health: { running: true, version: chrome.runtime.getManifest().version },
      active_session:
        activeSession && activeSession.status === "active"
          ? describeActiveSession(activeSession)
          : null,
      active_challenge: activeChallenge,
    };
  },

  // Blocklist ────────────────────────────────────────────────────────────────

  listBlocklist: async (): Promise<DomainEntry[]> => storageGet("blocklist"),

  addBlocklist: async (domain: string): Promise<number> => {
    const norm = normalizeDomain(domain);
    if (!norm) throw new Error("Invalid site. Use letters, numbers, dots, hyphens, or a leading * wildcard (for example, *game).");
    const envelope = await sendToBackground<number>({
      type: "list:add-blocklist",
      domain: norm,
    });
    return unwrap(envelope);
  },

  removeBlocklist: async (id: number): Promise<null> => {
    // The service keys removals by domain string: extension storage ids and
    // database ids are unrelated. Send both so the worker can resolve the
    // local row and still target the exact domain on the desktop.
    const entry = (await storageGet("blocklist")).find((d) => d.id === id);
    const envelope = await sendToBackground<null>({
      type: "list:remove-blocklist",
      id,
      domain: entry?.domain,
    });
    return unwrap(envelope);
  },

  // Whitelist ────────────────────────────────────────────────────────────────

  listWhitelist: async (): Promise<DomainEntry[]> => storageGet("whitelist"),

  addWhitelist: async (domain: string): Promise<number> => {
    const norm = normalizeDomain(domain);
    if (!norm) throw new Error("Invalid site. Use letters, numbers, dots, hyphens, or a leading * wildcard (for example, *game).");
    const envelope = await sendToBackground<number>({
      type: "list:add-whitelist",
      domain: norm,
    });
    return unwrap(envelope);
  },

  removeWhitelist: async (id: number): Promise<null> => {
    const entry = (await storageGet("whitelist")).find((d) => d.id === id);
    const envelope = await sendToBackground<null>({
      type: "list:remove-whitelist",
      id,
      domain: entry?.domain,
    });
    return unwrap(envelope);
  },

  // Temporary allowlist — worker owns cap, wait, validation, pruning, and storage.
  listTemporaryAllows: async (): Promise<TemporaryAllowEntry[]> => {
    const envelope = await sendToBackground<TemporaryAllowEntry[]>({ type: "tempAllow:list" });
    return unwrap(envelope);
  },

  prepareTemporaryAllow: async (): Promise<TemporaryAllowPrepareResult> => {
    const envelope = await sendToBackground<TemporaryAllowPrepareResult>({
      type: "tempAllow:prepare",
    });
    return unwrap(envelope);
  },

  addTemporaryAllow: async (
    domain: string,
    durationValue: number,
    durationUnit: TemporaryAllowUnit,
    reason: string,
    attemptId: string
  ): Promise<TemporaryAllowEntry> => {
    const envelope = await sendToBackground<TemporaryAllowEntry>({
      type: "tempAllow:add",
      domain,
      duration_value: durationValue,
      duration_unit: durationUnit,
      reason,
      attempt_id: attemptId,
    });
    return unwrap(envelope);
  },

  removeTemporaryAllow: async (id: string): Promise<null> => {
    const envelope = await sendToBackground<null>({
      type: "tempAllow:remove",
      id,
    });
    return unwrap(envelope);
  },


  // Sessions & Challenges ────────────────────────────────────────────────────

  getSchedules: async (): Promise<Schedule[]> => storageGet("schedules"),
  listSchedules: async (): Promise<Schedule[]> => storageGet("schedules"),

  createSchedule: async (
    start_time: string,
    end_time: string,
    mode: SessionMode,
    days_of_week: number[] = ALL_DAYS,
    ends_on: string | null = null
  ): Promise<Schedule> => {
    const envelope = await sendToBackground<Schedule>({
      type: "schedule:create",
      start_time,
      end_time,
      mode,
      days_of_week,
      ends_on,
    });
    return unwrap(envelope);
  },

  updateSchedule: async (
    id: string,
    start_time: string,
    end_time: string,
    mode: SessionMode,
    days_of_week: number[],
    ends_on: string | null
  ): Promise<Schedule> => {
    const envelope = await sendToBackground<Schedule>({
      type: "schedule:update",
      id,
      start_time,
      end_time,
      mode,
      days_of_week,
      ends_on,
    });
    return unwrap(envelope);
  },

  deleteSchedule: async (id: string): Promise<null> => {
    const envelope = await sendToBackground<null>({
      type: "schedule:delete",
      id,
    });
    return unwrap(envelope);
  },

  startChallenge: async (): Promise<ActiveChallengeView> => {
    const envelope = await sendToBackground<ActiveChallengeView>({
      type: "challenge:mint",
    });
    return unwrap(envelope);
  },

  verifyChallenge: async (proof: ChallengeProof): Promise<StopPassView> => {
    const envelope = await sendToBackground<StopPassView>({
      type: "challenge:verify",
      proof,
    });
    return unwrap(envelope);
  },

  cancelChallenge: async (): Promise<null> => {
    const envelope = await sendToBackground<null>({
      type: "challenge:cancel",
    });
    return unwrap(envelope);
  },

  startSession: async (
    mode: SessionMode,
    duration_minutes: number,
    preset_id?: string
  ): Promise<null> => {
    const envelope = await sendToBackground<null>({
      type: "session:start",
      mode,
      duration_minutes,
      preset_id,
    });
    return unwrap(envelope);
  },

  stopSession: async (passToken?: string): Promise<null> => {
    const envelope = await sendToBackground<null>({
      type: "session:stop",
      ...(passToken ? { pass_token: passToken } : {}),
    });
    return unwrap(envelope);
  },

  /**
   * Envelope-returning status probe, mirroring the desktop ipc so both
   * layers keep identical signatures. In the extension the background
   * service always exists; a failure surfaces as an arm instead of a throw.
   */
  getStatusSafe: async (): Promise<BridgeEnvelope<ServiceStatus>> => {
    try {
      return { ok: true, data: await ipc.getStatus() };
    } catch (e) {
      const error = e as Error & { kind?: BridgeFailureKind };
      return { ok: false, kind: error.kind ?? "unavailable", message: errorMessage(e) };
    }
  },

  // History ──────────────────────────────────────────────────────────────────

  listHistory: async (limit: number = 50): Promise<Session[]> => {
    const history = await storageGet("history");
    return history.slice(0, limit);
  },

  clearHistory: async (): Promise<null> => {
    const envelope = await sendToBackground<null>({ type: "history:clear" });
    return unwrap(envelope);
  },

  // Settings ─────────────────────────────────────────────────────────────────

  getSettings: async (): Promise<AppSettings> => {
    const stored = await storageGet("settings");
    return {
      ...stored,
      stop_challenge_lockdown: stored.stop_challenge_lockdown ?? true,
      stop_challenge_focus: stored.stop_challenge_focus ?? false,
    };
  },

  updateSettings: async (settings: AppSettings): Promise<null> => {
    const envelope = await sendToBackground<AppSettings>({
      type: "settings:update",
      settings,
    });
    await unwrap(envelope);
    return null;
  },

  /** Consume a rejection from a queue flush that happened while popup was closed. */
  takeSyncError: async (): Promise<string | null> => {
    const envelope = await sendToBackground<string | null>({ type: "sync:take-error" });
    return unwrap(envelope);
  },

  checkNativePolicy: async (): Promise<boolean> => {
    if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
      return false;
    }
    try {
      const envelope = await sendToBackground<boolean>({ type: "native:check" });
      if (envelope.ok && typeof envelope.data === "boolean") {
        return envelope.data;
      }
      return false;
    } catch (error) {
      console.error("[ipc] checkNativePolicy failed:", error);
      return false;
    }
  },
};
