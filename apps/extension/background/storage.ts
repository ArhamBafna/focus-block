import {
  type ActiveSessionRecord,
  type ArchivedOutcome,
  type ArchivedSessionRecord,
  type SessionChallengeSnapshot,
  type SettingsRecord,
  type StorageData,
} from "../shared/storage-types";

// ── Constants ────────────────────────────────────────────────────────────────

export const ALARM_SESSION_EXPIRY = "focus_session_expiry";
export const ALARM_SCHEDULE_BOUNDARY = "focus_schedule_boundary";
export const ALARM_TEMP_ALLOW_EXPIRY = "focus_temp_allow_expiry";
export const ALARM_NATIVE_SYNC = "focus_native_sync";
export const ALARM_NATIVE_RECONNECT = "focus_native_reconnect";

/**
 * Ceiling on a stored list. Two browser rules are generated per entry, so this
 * keeps the whole list far inside Chrome's documented 30,000 dynamic-rule
 * ceiling and inside the policy snapshot the native bridge carries. A list that
 * would reach the ceiling is refused when typed, not silently truncated later
 * (FB-SEC-011).
 */
export const MAX_STORED_LIST_ENTRIES = 2000;

export const CHALLENGE_TYPES = ["countdown", "typing", "pattern", "math", "reflection"] as const;
export const VALID_STOP_CHALLENGES = ["none", "random", ...CHALLENGE_TYPES] as const;

export const TYPING_CHALLENGE_TEXT =
  "I'm stopping this focus session early because I'm letting a quick urge get the better of me. I know I set up this block when I was thinking clearly, to help me get things done. By turning it off now, I'm choosing to waste my time on cheap distractions instead of doing the actual work I promised myself I would do. I know I'll regret this choice as soon as I close this screen, but I'm still doing it. I'm giving in to this urge and giving up the progress I would make if I stayed in this session.";

export const DEFAULT_SETTINGS: SettingsRecord = {
  auto_start: false,
  block_windows_services: false,
  stop_challenge: "none",
  stop_challenge_lockdown: true,
  stop_challenge_focus: false,
  challenge_countdown_duration: 30,
  challenge_countdown_breathing: false,
};

export const NATIVE_HOST_NAME = "com.focusblock.bridge";

/**
 * A mirrored session is refreshed every minute. If the refresh stops arriving
 * (desktop app quit, service uninstalled) the mirror expires on its own instead
 * of blocking Chrome forever. The same grace covers desktop sessions that have
 * no planned end, because the extension cannot represent "no duration".
 */
export const NATIVE_MIRROR_REFRESH_GRACE_SEC = 600;

/**
 * How long a mirror may keep blocking while the native host cannot be reached.
 * Long enough to ride out a service restart or a wake-from-sleep, short enough
 * that an uninstalled or wedged service cannot block Chrome forever.
 */
export const NATIVE_MIRROR_MAX_UNVERIFIED_SEC = 600;

// ── Storage helpers ──────────────────────────────────────────────────────────

export function storageGet<K extends keyof StorageData>(
  key: K
): Promise<StorageData[K] | undefined> {
  return new Promise((resolve) => {
    chrome.storage.local.get(key, (result) => {
      resolve(result[key] as StorageData[K] | undefined);
    });
  });
}

export function storageSet<K extends keyof StorageData>(
  key: K,
  value: StorageData[K]
): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [key]: value }, resolve);
  });
}

/** Untyped read for keys whose stored value may predate the current shape. */
export function storageGetRaw(key: string): Promise<unknown> {
  return new Promise((resolve) => {
    chrome.storage.local.get(key, (result) => resolve(result[key]));
  });
}

/** Write only when the value actually differs, so reconcile passes never self-trigger. */
export async function setIfChanged<K extends keyof StorageData>(
  key: K,
  value: StorageData[K]
): Promise<boolean> {
  const current = await storageGet(key);
  if (JSON.stringify(current) === JSON.stringify(value)) return false;
  await storageSet(key, value);
  return true;
}

// ── Mutation lock ────────────────────────────────────────────────────────────
//
// All state-mutating work (reconcile passes, session start/stop/expire from the
// popup) runs inside one serialized queue. Overlapping triggers coalesce into a
// single follow-up pass instead of running concurrently, which is what used to
// lose history entries and temporary allows.

let mutationTail: Promise<unknown> = Promise.resolve();

export function withLock<T>(task: () => Promise<T>): Promise<T> {
  const run = mutationTail.then(task, task);
  mutationTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

// ── Reconcile handler hooks (avoiding circular module dependencies) ───────────

let applyBlockingStateHandler: (() => Promise<void>) | null = null;
let requestReconcileHandler: (() => Promise<void>) | null = null;

export function registerReconcileHandlers(handlers: {
  applyBlockingStateUnlocked: () => Promise<void>;
  requestReconcile: () => Promise<void>;
}): void {
  applyBlockingStateHandler = handlers.applyBlockingStateUnlocked;
  requestReconcileHandler = handlers.requestReconcile;
}

export async function runApplyBlockingStateUnlocked(): Promise<void> {
  if (!applyBlockingStateHandler) {
    throw new Error("Blocking state handler not registered");
  }
  return applyBlockingStateHandler();
}

export async function runRequestReconcile(): Promise<void> {
  if (!requestReconcileHandler) {
    throw new Error("Reconcile handler not registered");
  }
  return requestReconcileHandler();
}

// ── Shared token, settings & session archival helpers ────────────────────────

export function generateToken(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function generateSecretToken(): string {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(24);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${generateToken()}-${generateToken()}`;
}

export async function getSettingsUnlocked(): Promise<SettingsRecord> {
  const stored = await storageGet("settings");
  if (!stored || typeof stored !== "object") {
    return { ...DEFAULT_SETTINGS };
  }
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    stop_challenge_lockdown: stored.stop_challenge_lockdown ?? true,
    stop_challenge_focus: stored.stop_challenge_focus ?? false,
  };
}

export async function getEffectiveChallengeSettings(
  session: ActiveSessionRecord
): Promise<SettingsRecord> {
  if (session.challenge_settings) {
    return {
      ...DEFAULT_SETTINGS,
      ...session.challenge_settings,
    };
  }
  return getSettingsUnlocked();
}

export function challengeSnapshot(settings: SettingsRecord): SessionChallengeSnapshot {
  return {
    stop_challenge: settings.stop_challenge,
    stop_challenge_lockdown: settings.stop_challenge_lockdown,
    stop_challenge_focus: settings.stop_challenge_focus,
    challenge_countdown_duration: settings.challenge_countdown_duration,
    challenge_countdown_breathing: settings.challenge_countdown_breathing,
  };
}

export async function clearSessionScopedEphemera(): Promise<void> {
  await setIfChanged("temporary_allowlist", []);
  await setIfChanged("active_challenge", null);
  await setIfChanged("stop_pass", null);
  await setIfChanged("pending_temp_allow", null);
  await chrome.alarms.clear(ALARM_TEMP_ALLOW_EXPIRY);
}

export async function pushHistory(archived: ArchivedSessionRecord): Promise<void> {
  const rawHistory = await storageGet("history");
  const history: ArchivedSessionRecord[] = Array.isArray(rawHistory) ? rawHistory : [];
  history.unshift(archived);
  await storageSet("history", history);
}

export async function finalizeActiveSession(
  outcome: ArchivedOutcome
): Promise<ArchivedSessionRecord | null> {
  const session = await storageGet("active_session");
  if (!session) return null;

  const archived: ArchivedSessionRecord = {
    ...session,
    status: outcome,
    ended_at: new Date().toISOString(),
  };
  await pushHistory(archived);
  await storageSet("active_session", null);
  await clearSessionScopedEphemera();
  return archived;
}

/**
 * Drops the mirror without archiving anything: the session it mirrors already
 * lives in the service database, so inventing an extension history row would
 * double-count it. Any stop challenge shown for it ends with it.
 */
export async function clearMirror(): Promise<void> {
  await storageSet("active_session", null);
  await setIfChanged("mirror_unverified_since", null);
  await clearSessionScopedEphemera();
}
