/**
 * Focus Blocker — Chrome Extension Service Worker
 *
 * Responsibilities:
 * 1. Listen for changes in chrome.storage.local (blocklist + active_session)
 * 2. When a session is active: install declarativeNetRequest dynamic rules
 *    that redirect all blocked domains → the extension's blocked page.
 * 3. When a session ends / stops: remove all dynamic blocking rules.
 * 4. Handle chrome.alarms for session auto-expiry.
 *
 * NO UI dependencies. Pure background logic.
 */

// ── Types (owned by popup/lib/storage; mirrored here for the worker bundle) ─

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
  mode: "blocklist" | "lockdown";
  started_at: string;
  planned_duration_sec: number;
  blocklist_snapshot: string[];
  whitelist_snapshot: string[];
  scheduled_schedule_id?: string | null;
  /**
   * Mirrored desktop sessions only: the desktop session's real end time, or
   * null when it has none. `planned_duration_sec` cannot express "no end"
   * because it doubles as the expiry fallback for a dead mirror.
   */
  ends_at?: string | null;
  challenge_settings?: SessionChallengeSnapshot;
  temp_allow_count?: number;
  temporary_allows?: SessionTemporaryAllowLog[];
}

/** A live session occupying the active slot. */
export interface ActiveSessionRecord extends SessionBase {
  status: "active";
  ended_at: null;
}

/** Why an archived session finished. Expire completes; stop/supersede stop; schedule deletion cancels. */
type ArchivedOutcome = "completed" | "stopped" | "cancelled";

/** A finished session, as stored in history. */
export interface ArchivedSessionRecord extends SessionBase {
  status: ArchivedOutcome;
  ended_at: string;
}

export interface Schedule {
  id: string;
  start_time: string;
  end_time: string;
  mode: "blocklist" | "lockdown";
  days_of_week?: number[];
  ends_on?: string | null;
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

export interface StopPassRecord {
  token: string;
  session_id: string;
  challenge_id: string;
  issued_at: number;
  expires_at: number;
  used: boolean;
}

export interface TemporaryAllowRecord {
  id: string;
  domain: string;
  reason?: string;
  created_at?: string;
  duration_sec?: number;
  expires_at: number;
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

/** A site-list edit that has not been acknowledged by the desktop service yet. */
export interface PendingSyncAction {
  id: string;
  type: "add_blocklist" | "remove_blocklist" | "add_whitelist" | "remove_whitelist";
  domain: string;
  timestamp: number;
}

interface StorageData {
  blocklist: { id: number; domain: string }[];
  whitelist: { id: number; domain: string }[];
  temporary_allowlist: TemporaryAllowRecord[];
  schedules: Schedule[];
  active_session: ActiveSessionRecord | null;
  history: ArchivedSessionRecord[];
  schedule_suppressed_until: number | null;
  active_challenge: ActiveChallenge | null;
  stop_pass: StopPassRecord | null;
  pending_temp_allow: PendingTempAllowAttempt | null;
  settings: SettingsRecord;
  /** Epoch ms of the first native-host failure while a mirror was live. */
  mirror_unverified_since: number | null;
  /** Durable offline queue; the worker itself is ephemeral. */
  pending_sync_actions: PendingSyncAction[];
  /** Last rejection shown by the popup after a later queue flush. */
  sync_error: string | null;
}

// ── Constants ────────────────────────────────────────────────────────────────

const ALARM_SESSION_EXPIRY = "focus_session_expiry";
const ALARM_SCHEDULE_BOUNDARY = "focus_schedule_boundary";
const ALARM_TEMP_ALLOW_EXPIRY = "focus_temp_allow_expiry";
const ALARM_NATIVE_SYNC = "focus_native_sync";
// Rule IDs start at 1. We use IDs 1..N for blocked domains.
// We reserve no IDs for anything else.
const BASE_RULE_ID = 1;
const BLOCKED_PAGE_PATH = "blocked/index.html";

// ── Storage helpers ──────────────────────────────────────────────────────────

function storageGet<K extends keyof StorageData>(key: K): Promise<StorageData[K] | undefined> {
  return new Promise((resolve) => {
    chrome.storage.local.get(key, (result) => {
      resolve(result[key] as StorageData[K] | undefined);
    });
  });
}

function storageSet<K extends keyof StorageData>(key: K, value: StorageData[K]): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [key]: value }, resolve);
  });
}

/** Untyped read for keys whose stored value may predate the current shape. */
function storageGetRaw(key: string): Promise<unknown> {
  return new Promise((resolve) => {
    chrome.storage.local.get(key, (result) => resolve(result[key]));
  });
}

/** Write only when the value actually differs, so reconcile passes never self-trigger. */
async function setIfChanged<K extends keyof StorageData>(key: K, value: StorageData[K]): Promise<boolean> {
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

let reconcileRequested = false;

export async function requestReconcile(): Promise<void> {
  // Waking from sleep usually lands here before the native-sync tick, so a live
  // desktop session gets one chance to renew its mirror lease first.
  await renewMirrorLeaseIfExpired();
  reconcileRequested = true;
  await withLock(async () => {
    while (reconcileRequested) {
      reconcileRequested = false;
      try {
        await applyBlockingStateUnlocked();
      } catch (error) {
        // A failed pass must never become an unhandled rejection; the next
        // trigger retries and blocking keeps working for valid entries.
        console.error("[FocusBlocker] Reconcile pass failed:", error);
      }
    }
  });
}

// ── Rule management ──────────────────────────────────────────────────────────

/**
 * Same contract as the popup's normalizeDomain validator: only plain domains
 * and leading-`*` wildcards over a safe charset may reach the rules engine.
 */
const SAFE_DOMAIN_CHARS = /^[a-z0-9.-]+$/;

/**
 * Ceiling on a stored list. Two browser rules are generated per entry, so this
 * keeps the whole list far inside Chrome's documented 30,000 dynamic-rule
 * ceiling and inside the policy snapshot the native bridge carries. A list that
 * would reach the ceiling is refused when typed, not silently truncated later
 * (FB-SEC-011).
 */
export const MAX_STORED_LIST_ENTRIES = 2000;

export function isValidStoredDomain(domain: unknown): boolean {
  if (typeof domain !== "string") return false;
  const str = domain.toLowerCase();

  if (str.startsWith("*")) {
    const matchText = str.slice(1);
    return matchText.length >= 4 && SAFE_DOMAIN_CHARS.test(matchText);
  }

  return str.includes(".") && SAFE_DOMAIN_CHARS.test(str);
}

/** Escape every regex metacharacter so a stored entry can never corrupt a regexFilter. */
function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function addDomainRules(
  rules: chrome.declarativeNetRequest.Rule[],
  domain: string,
  priority: number,
  action: chrome.declarativeNetRequest.RuleAction,
  nextId: number
): number {
  if (!isValidStoredDomain(domain)) {
    if (domain) console.warn(`[FocusBlocker] Skipping invalid stored entry: ${JSON.stringify(domain)}`);
    return nextId;
  }

  const resourceTypes = [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME];
  // The block notice receives the entry the user blocked, never the address that
  // was blocked. Substituting the whole matched URL (\0) put the path and the
  // search terms into a browser-visible extension URL, so a blocked search was
  // written into the URL bar and kept in browser history (FB-SEC-036).
  const noticeLabel = domain.startsWith("*") ? domain.slice(1) : domain;

  if (domain.startsWith("*")) {
    const matchText = domain.slice(1);

    let ruleAction = action;
    let condition: chrome.declarativeNetRequest.RuleCondition = { urlFilter: `*${matchText}*`, resourceTypes };

    if (action.type === chrome.declarativeNetRequest.RuleActionType.REDIRECT && action.redirect?.url) {
      const regexStr = `^https?://.*${escapeRegex(matchText)}.*`;
      ruleAction = {
        type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
        redirect: {
          regexSubstitution: `${action.redirect.url}?url=${noticeLabel}`
        }
      };
      condition = { regexFilter: regexStr, resourceTypes };
    }

    rules.push({
      id: nextId++,
      priority,
      action: ruleAction,
      condition,
    });
    return nextId;
  }

  // Keep exact-domain behavior unchanged: main domain plus explicit www.
  for (const urlFilter of [`||${domain}^`, `||www.${domain}^`]) {
    let ruleAction = action;
    let condition: chrome.declarativeNetRequest.RuleCondition = { urlFilter, resourceTypes };

    if (action.type === chrome.declarativeNetRequest.RuleActionType.REDIRECT && action.redirect?.url) {
      // urlFilter format is ||domain^. To capture the full URL for substitution we use regexFilter.
      // match any protocol, optional subdomains matching our urlFilter intent, the domain, and any path.
      const isWww = urlFilter.startsWith('||www.');
      const exactDomain = isWww ? `www.${domain}` : domain;
      const regexStr = `^https?://([^/]*\\.)?(${escapeRegex(exactDomain)})(/.*)?$`;

      ruleAction = {
        type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
        redirect: {
          regexSubstitution: `${action.redirect.url}?url=${noticeLabel}`
        }
      };
      condition = { regexFilter: regexStr, resourceTypes };
    }

    rules.push({
      id: nextId++,
      priority,
      action: ruleAction,
      condition,
    });
  }
  return nextId;
}

/** Build blocklist rules. Allowlist entries use higher priority than blocks. */
export function buildRules(
  blocklist: string[],
  whitelist: string[],
  temporaryAllows: string[],
  extensionId: string
): chrome.declarativeNetRequest.Rule[] {
  const blockedPageUrl = `chrome-extension://${extensionId}/${BLOCKED_PAGE_PATH}`;
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  let id = BASE_RULE_ID;

  for (const domain of whitelist) {
    id = addDomainRules(rules, domain, 2, { type: chrome.declarativeNetRequest.RuleActionType.ALLOW }, id);
  }
  for (const domain of temporaryAllows) {
    id = addDomainRules(rules, domain, 3, { type: chrome.declarativeNetRequest.RuleActionType.ALLOW }, id);
  }
  for (const domain of blocklist) {
    id = addDomainRules(rules, domain, 1, {
      type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
      redirect: { url: blockedPageUrl },
    }, id);
  }

  return rules;
}

/**
 * Given a whitelist, generate rules for lockdown mode.
 * Blocks EVERYTHING (priority 1) except whitelisted domains and extension pages (priority 2).
 */
export function buildLockdownRules(
  whitelist: string[],
  temporaryAllows: string[],
  extensionId: string
): chrome.declarativeNetRequest.Rule[] {
  const blockedPageUrl = `chrome-extension://${extensionId}/${BLOCKED_PAGE_PATH}`;
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  let id = BASE_RULE_ID;

  // 1. Allow rules for whitelisted domains (priority 2)
  for (const domain of whitelist) {
    id = addDomainRules(rules, domain, 2, { type: chrome.declarativeNetRequest.RuleActionType.ALLOW }, id);
  }

  // Temporary exceptions always win, including when permanent rules conflict.
  for (const domain of temporaryAllows) {
    id = addDomainRules(rules, domain, 3, { type: chrome.declarativeNetRequest.RuleActionType.ALLOW }, id);
  }

  // 2. Allow rule for extension pages so the popup and blocked page still work (priority 2)
  rules.push({
    id: id++,
    priority: 2,
    action: { type: chrome.declarativeNetRequest.RuleActionType.ALLOW },
    condition: {
      urlFilter: `chrome-extension://${extensionId}/*`,
      resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME],
    },
  });

  // 3. Catch-all redirect rule (priority 1)
  rules.push({
    id: id++,
    priority: 1,
    action: {
      type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
      redirect: { url: blockedPageUrl },
    },
    condition: {
      resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME],
    },
  });

  return rules;
}

/**
 * Remove all existing dynamic rules and optionally install new ones.
 * Skips the DNR round-trip when the rule set is byte-identical to the last
 * applied one, so reconcile passes never churn the rules engine.
 */
let lastRulesJson: string | null = null;

async function updateBlockingRules(newRules: chrome.declarativeNetRequest.Rule[]): Promise<void> {
  const json = JSON.stringify(newRules);
  if (json === lastRulesJson) return;

  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const existingIds = existing.map((r) => r.id);

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existingIds,
    addRules: newRules,
  });
  lastRulesJson = json;

  console.log(
    `[FocusBlocker] Rules updated: removed ${existingIds.length}, added ${newRules.length}`
  );
}

/**
 * Clear all blocking rules (session ended).
 */
async function clearAllRules(): Promise<void> {
  await updateBlockingRules([]);
}

export const MAX_TEMPORARY_ALLOWS_PER_SESSION = 5;
export const TEMP_ALLOW_WAIT_BASE_SEC = 30;
export const TEMP_ALLOW_WAIT_STEP_SEC = 30;
export const TEMP_ALLOW_WAIT_CEILING_SEC = 150;
const TEMP_ALLOW_ATTEMPT_TTL_MS = 10 * 60 * 1000;
const CHALLENGE_TTL_MS = 15 * 60 * 1000;
const STOP_PASS_TTL_MS = 5 * 60 * 1000;

export const CHALLENGE_TYPES = ["countdown", "typing", "pattern", "math", "reflection"] as const;
const VALID_STOP_CHALLENGES = ["none", "random", ...CHALLENGE_TYPES] as const;

export const TYPING_CHALLENGE_TEXT =
  "I'm stopping this focus session early because I'm letting a quick urge get the better of me. I know I set up this block when I was thinking clearly, to help me get things done. By turning it off now, I'm choosing to waste my time on cheap distractions instead of doing the actual work I promised myself I would do. I know I'll regret this choice as soon as I close this screen, but I'm still doing it. I, now, therefore, succumb to my urge and let go of the countless opportunities that will occur if I resume this session.";

export const DEFAULT_SETTINGS: SettingsRecord = {
  auto_start: false,
  block_windows_services: false,
  stop_challenge: "none",
  stop_challenge_lockdown: true,
  stop_challenge_focus: false,
  challenge_countdown_duration: 30,
  challenge_countdown_breathing: false,
};

function generateToken(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function generateSecretToken(): string {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(24);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${generateToken()}-${generateToken()}`;
}

export function shouldTriggerStopChallenge(
  mode: "blocklist" | "lockdown",
  settings: Pick<SettingsRecord, "stop_challenge" | "stop_challenge_lockdown" | "stop_challenge_focus"> | null | undefined
): boolean {
  if (!settings || settings.stop_challenge === "none") return false;
  return (
    (mode === "lockdown" && Boolean(settings.stop_challenge_lockdown)) ||
    (mode === "blocklist" && Boolean(settings.stop_challenge_focus))
  );
}

async function getSettingsUnlocked(): Promise<SettingsRecord> {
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

async function getEffectiveChallengeSettings(session: ActiveSessionRecord): Promise<SettingsRecord> {
  if (session.challenge_settings) {
    return {
      ...DEFAULT_SETTINGS,
      ...session.challenge_settings,
    };
  }
  return getSettingsUnlocked();
}

function challengeSnapshot(settings: SettingsRecord): SessionChallengeSnapshot {
  return {
    stop_challenge: settings.stop_challenge,
    stop_challenge_lockdown: settings.stop_challenge_lockdown,
    stop_challenge_focus: settings.stop_challenge_focus,
    challenge_countdown_duration: settings.challenge_countdown_duration,
    challenge_countdown_breathing: settings.challenge_countdown_breathing,
  };
}

async function clearSessionScopedEphemera(): Promise<void> {
  await setIfChanged("temporary_allowlist", []);
  await setIfChanged("active_challenge", null);
  await setIfChanged("stop_pass", null);
  await setIfChanged("pending_temp_allow", null);
  await chrome.alarms.clear(ALARM_TEMP_ALLOW_EXPIRY);
}

async function getActiveTemporaryAllows(): Promise<TemporaryAllowRecord[]> {
  const entries = await storageGet("temporary_allowlist");
  const now = Date.now();
  const active = (Array.isArray(entries) ? entries : []).filter((entry) =>
    typeof entry?.id === "string" &&
    typeof entry.domain === "string" &&
    typeof entry.expires_at === "number" &&
    entry.expires_at > now
  );

  if (active.length !== (entries?.length ?? 0)) {
    await setIfChanged("temporary_allowlist", active);
  }
  return active;
}

async function scheduleTemporaryAllowExpiry(entries: { expires_at: number }[]): Promise<void> {
  await chrome.alarms.clear(ALARM_TEMP_ALLOW_EXPIRY);
  const nextExpiry = entries.reduce<number | null>((next, entry) =>
    next === null || entry.expires_at < next ? entry.expires_at : next,
  null);
  if (nextExpiry !== null) {
    await chrome.alarms.create(ALARM_TEMP_ALLOW_EXPIRY, { when: nextExpiry });
  }
}

// ── Recurring schedule helpers ──────────────────────────────────────────────

export function timeToMinutes(value: string): number | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function localDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function scheduleDays(schedule: Schedule): number[] {
  const days = Array.isArray(schedule.days_of_week)
    ? [...new Set(schedule.days_of_week.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))]
    : [];
  // Legacy schedules had no weekday choice and always repeated daily.
  return days.length > 0 ? days : [0, 1, 2, 3, 4, 5, 6];
}

export function scheduleRunsOn(schedule: Schedule, day: Date): boolean {
  const endsOn = typeof schedule.ends_on === "string" ? schedule.ends_on : null;
  return scheduleDays(schedule).includes(day.getDay()) && (endsOn === null || localDateKey(day) <= endsOn);
}

export function getCurrentSchedule(schedules: Schedule[], now = new Date()): Schedule | null {
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  return schedules.find((schedule) => {
    const start = timeToMinutes(schedule.start_time);
    const end = timeToMinutes(schedule.end_time);
    return scheduleRunsOn(schedule, now) && start !== null && end !== null && start < end && currentMinutes >= start && currentMinutes < end;
  }) ?? null;
}

export function getScheduleBoundary(schedule: Schedule, key: "start_time" | "end_time", day: Date): Date | null {
  const minutes = timeToMinutes(schedule[key]);
  if (minutes === null) return null;
  const boundary = new Date(day);
  boundary.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return boundary;
}

/**
 * Epoch ms until which schedules stay off after a manual stop of a scheduled
 * session. Wall-clock based (setHours), so the result tracks the local end
 * time across DST transitions instead of drifting by the offset change.
 * Falls back to the session's remaining duration when the end boundary is
 * missing or already past.
 */
export function computeScheduleSuppression(
  endMinutes: number | null,
  plannedDurationSec: number,
  now: Date
): number {
  if (endMinutes === null) return now.getTime() + plannedDurationSec * 1000;
  const scheduledEnd = new Date(now);
  scheduledEnd.setHours(Math.floor(endMinutes / 60), endMinutes % 60, 0, 0);

  // Spring-forward gap: the requested wall time does not exist that day and
  // the engine maps it past the jump. Clamp to the instant the clock resumes.
  const wallMinutes = scheduledEnd.getHours() * 60 + scheduledEnd.getMinutes();
  if (wallMinutes !== endMinutes) {
    scheduledEnd.setHours(Math.floor(endMinutes / 60) + 1, 0, 0, 0);
  }

  return scheduledEnd.getTime() > now.getTime()
    ? scheduledEnd.getTime()
    : now.getTime() + plannedDurationSec * 1000;
}

async function scheduleNextBoundaryAlarm(schedules: Schedule[]): Promise<void> {
  await chrome.alarms.clear(ALARM_SCHEDULE_BOUNDARY);
  if (schedules.length === 0) return;

  const now = new Date();
  const candidates: Date[] = [];
  for (let offset = 0; offset <= 7; offset += 1) {
    const day = new Date(now);
    day.setDate(now.getDate() + offset);
    for (const schedule of schedules) {
      if (!scheduleRunsOn(schedule, day)) continue;
      const start = getScheduleBoundary(schedule, "start_time", day);
      const end = getScheduleBoundary(schedule, "end_time", day);
      if (start && start.getTime() > Date.now() + 500) candidates.push(start);
      if (end && end.getTime() > Date.now() + 500) candidates.push(end);
    }
  }

  const nextBoundary = candidates.sort((a, b) => a.getTime() - b.getTime())[0];
  if (nextBoundary) {
    await chrome.alarms.create(ALARM_SCHEDULE_BOUNDARY, { when: nextBoundary.getTime() });
  }
}

// ── Session finalize (the one shared transition) ─────────────────────────────
//
// Expiry, manual stop, and schedule supersede all end a session through
// finalizeActiveSession. There is exactly one way to move a record from the
// active slot into history.

async function pushHistory(archived: ArchivedSessionRecord): Promise<void> {
  const rawHistory = await storageGet("history");
  const history: ArchivedSessionRecord[] = Array.isArray(rawHistory) ? rawHistory : [];
  history.unshift(archived);
  await storageSet("history", history);
}

async function finalizeActiveSession(outcome: ArchivedOutcome): Promise<ArchivedSessionRecord | null> {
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
 * A terminal-status record sitting in the active slot is a stray from a
 * partial write. On the next apply it is archived into history with its own
 * recorded end time (or now) and blocking rules are cleared.
 */
function isActiveSessionShape(value: unknown): value is ActiveSessionRecord {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    v.status === "active" &&
    (v.mode === "blocklist" || v.mode === "lockdown") &&
    typeof v.started_at === "string" &&
    typeof v.planned_duration_sec === "number" &&
    Array.isArray(v.blocklist_snapshot) &&
    Array.isArray(v.whitelist_snapshot)
  );
}

export async function migrateStrayActiveSession(): Promise<ActiveSessionRecord | null> {
  const value = await storageGetRaw("active_session");
  if (value === undefined || value === null) return null;

  if (isActiveSessionShape(value)) {
    // Normalize: live records never carry an end time.
    return { ...value, status: "active", ended_at: null };
  }

  const stray = value as Partial<ArchivedSessionRecord>;
  if (stray.status !== "completed" && stray.status !== "stopped") {
    console.warn("[FocusBlocker] Unrecognizable record in active slot; discarding.");
    await storageSet("active_session", null);
    return null;
  }

  console.warn("[FocusBlocker] Stray terminal record in active slot; archiving.");
  const archived: ArchivedSessionRecord = {
    id: typeof stray.id === "string" ? stray.id : `stray-${Date.now()}`,
    preset_id: typeof stray.preset_id === "string" ? stray.preset_id : null,
    mode: stray.mode === "lockdown" ? "lockdown" : "blocklist",
    started_at: typeof stray.started_at === "string" ? stray.started_at : new Date().toISOString(),
    planned_duration_sec:
      typeof stray.planned_duration_sec === "number" ? stray.planned_duration_sec : 0,
    blocklist_snapshot: Array.isArray(stray.blocklist_snapshot)
      ? stray.blocklist_snapshot
      : [],
    whitelist_snapshot: Array.isArray(stray.whitelist_snapshot)
      ? stray.whitelist_snapshot
      : [],
    scheduled_schedule_id:
      typeof stray.scheduled_schedule_id === "string" ? stray.scheduled_schedule_id : null,
    status: stray.status,
    ended_at: typeof stray.ended_at === "string" ? stray.ended_at : new Date().toISOString(),
  };
  await pushHistory(archived);
  await storageSet("active_session", null);
  await clearAllRules();
  await chrome.alarms.clear(ALARM_SESSION_EXPIRY);
  await clearSessionScopedEphemera();
  return null;
}

/**
 * Activates a schedule window's session, archiving whatever held the slot.
 * Callers must hold the mutation lock; every schedule trigger goes through
 * `applyBlockingStateUnlocked`, which passes in the session it already read.
 * A desktop mirror never reaches here: `applyBlockingStateUnlocked` keeps the
 * mirror in the slot for as long as it exists, so a schedule cannot take it
 * back and a mirror is never archived as a stopped extension session.
 */
async function activateScheduledSession(
  existing: ActiveSessionRecord | null,
  schedule: Schedule,
  now: Date
): Promise<ActiveSessionRecord> {
  if (existing) {
    // Superseded by the new scheduled session.
    await finalizeActiveSession("stopped");
  }

  const blocklist = ((await storageGet("blocklist")) ?? []).map((entry) => entry.domain);
  const whitelist = ((await storageGet("whitelist")) ?? []).map((entry) => entry.domain);
  const settings = await getSettingsUnlocked();
  const end = getScheduleBoundary(schedule, "end_time", now);
  const remaining = end ? Math.max(1, Math.ceil((end.getTime() - now.getTime()) / 1000)) : 1;
  const session: ActiveSessionRecord = {
    id: `scheduled-${schedule.id}-${now.getTime()}`,
    preset_id: null,
    mode: schedule.mode,
    started_at: now.toISOString(),
    ended_at: null,
    planned_duration_sec: remaining,
    status: "active",
    blocklist_snapshot: blocklist,
    whitelist_snapshot: whitelist,
    scheduled_schedule_id: schedule.id,
    challenge_settings: challengeSnapshot(settings),
    temp_allow_count: 0,
    temporary_allows: [],
  };

  await storageSet("active_session", session);
  return session;
}

// ── Session expiry ───────────────────────────────────────────────────────────

/** Public entry point: serializes against every other mutation. */
export async function expireSession(): Promise<void> {
  // The popup sends this on every open. A mirror's stored duration is only a
  // keep-alive lease, so a live desktop session gets to renew it before the lease
  // is allowed to end blocking; that is what stops a wake-from-sleep from
  // unblocking Chrome while the desktop session is still running. The check is
  // forced because the user is looking: a session the desktop already ended must
  // not still be shown as running.
  await renewMirrorLeaseIfExpired(true);
  return withLock(expireSessionUnlocked);
}

/**
 * The expiry transition itself. Callers must already hold the mutation lock;
 * every exported mutator takes it, and internal callers are inside it.
 */
async function expireSessionUnlocked(): Promise<void> {
  const session = await storageGet("active_session");
  if (!session) return;

  // A manual session started after this expiry was scheduled must survive.
  // Stale alarms racing a fresh start are no-ops; real expiry still fires.
  if (session.scheduled_schedule_id) {
    const schedules = (await storageGet("schedules")) ?? [];
    const currentSchedule = getCurrentSchedule(schedules);
    if (currentSchedule && currentSchedule.id === session.scheduled_schedule_id) {
      const end = getScheduleBoundary(currentSchedule, "end_time", new Date());
      if (end && end.getTime() > Date.now()) {
        return; // Schedule window is still active; do not expire
      }
    }
  } else {
    const elapsed = Math.floor((Date.now() - new Date(session.started_at).getTime()) / 1000);
    if (elapsed < session.planned_duration_sec) return;
  }

  // A mirror is only a view of a desktop session, so its expiry is not a real
  // session end: clear it without inventing a history entry. This runs after the
  // elapsed check above because the popup asks the worker to expire on every
  // status read, and an unconditional clear would unblock Chrome mid-session.
  if (mirrorSession(session)) {
    await clearMirror();
    await clearAllRules();
    await chrome.alarms.clear(ALARM_SESSION_EXPIRY);
    return;
  }

  // A scheduled session whose schedule was deleted mid-session is cancelled,
  // not completed (issue #25).
  const outcome = await scheduledSessionOutcome(session.scheduled_schedule_id ?? null);
  await finalizeActiveSession(outcome);

  await clearAllRules();
  await chrome.alarms.clear(ALARM_SESSION_EXPIRY);
  console.log("[FocusBlocker] Session expired, blocking rules cleared.");
}

/**
 * A scheduled session that is no longer inside its window either ran to its
 * end boundary (completed) or lost its schedule to deletion (cancelled).
 */
async function scheduledSessionOutcome(scheduledId: string | null): Promise<ArchivedOutcome> {
  if (!scheduledId) return "completed";
  const schedules = (await storageGet("schedules")) ?? [];
  return schedules.some((schedule) => schedule.id === scheduledId) ? "completed" : "cancelled";
}

// ── Core: apply state ────────────────────────────────────────────────────────

/** Public entry point: serializes against every other mutation. */
export function applyBlockingState(): Promise<void> {
  return withLock(applyBlockingStateUnlocked);
}

/**
 * Read current storage state and apply blocking rules accordingly.
 * Callers must already hold the mutation lock; every trigger (startup, storage
 * change, alarm, popup mutation) enters through a locked wrapper.
 */
async function applyBlockingStateUnlocked(): Promise<void> {
  const schedules = (await storageGet("schedules")) ?? [];
  await scheduleNextBoundaryAlarm(schedules);
  const temporaryAllows = await getActiveTemporaryAllows();
  await scheduleTemporaryAllowExpiry(temporaryAllows);

  const suppressedUntil = await storageGet("schedule_suppressed_until");
  const scheduleSuppressed = typeof suppressedUntil === "number" && suppressedUntil > Date.now();
  if (typeof suppressedUntil === "number" && !scheduleSuppressed) {
    await setIfChanged("schedule_suppressed_until", null);
  }

  const currentSchedule = scheduleSuppressed ? null : getCurrentSchedule(schedules);
  // Reads also migrate any stray terminal record out of the active slot.
  let session = await migrateStrayActiveSession();

  // The desktop policy is the enforcement authority: while a mirror holds the
  // slot, a schedule window does not take it back. The window resumes as soon
  // as the desktop session ends and the mirror is cleared.
  const mirrored = mirrorSession(session);
  if (currentSchedule && !mirrored) {
    if (!session || session.scheduled_schedule_id !== currentSchedule.id) {
      session = await activateScheduledSession(session, currentSchedule, new Date());
    } else {
      const end = getScheduleBoundary(currentSchedule, "end_time", new Date());
      if (end && end.getTime() <= Date.now()) {
        await expireSessionUnlocked();
        return;
      }
      // planned_duration_sec stays frozen at the activation value; the expiry
      // alarm below is recomputed from live time without rewriting storage.
    }
  } else if (session?.scheduled_schedule_id) {
    // The window is over or the schedule was deleted; the label must tell
    // those two apart (issue #25).
    const outcome = await scheduledSessionOutcome(session.scheduled_schedule_id);
    await finalizeActiveSession(outcome);
    await clearAllRules();
    await chrome.alarms.clear(ALARM_SESSION_EXPIRY);
    return;
  }

  if (!session) {
    // No active session — clear all rules and session-scoped ephemera
    await clearAllRules();
    await chrome.alarms.clear(ALARM_SESSION_EXPIRY);
    await clearSessionScopedEphemera();
    return;
  }

  // Check if session has already expired. A mirror has no schedule, and its
  // stored duration is only a keep-alive lease, so time alone must never end it:
  // the lease can run out between the renewal check and this pass, and unblocking
  // Chrome on that stale decision would let the desktop session run unprotected.
  // A mirror is ended by a verified answer (inactive policy) or by the bounded
  // silence window, both of which happen outside this pass; the alarm below is
  // re-armed for one second so the next attempt lands immediately.
  const elapsed = Math.floor((Date.now() - new Date(session.started_at).getTime()) / 1000);
  const leaseSpent = !session.scheduled_schedule_id && elapsed >= session.planned_duration_sec;
  if (leaseSpent) {
    if (!mirrorSession(session)) {
      await expireSessionUnlocked();
      return;
    }
    // A mirror only ends on time once the service has been silent for the whole
    // bound; before that, the next renewal is what decides.
    const unverifiedSince = await storageGet("mirror_unverified_since");
    if (
      typeof unverifiedSince === "number" &&
      Date.now() - unverifiedSince >= NATIVE_MIRROR_MAX_UNVERIFIED_SEC * 1000
    ) {
      await expireSessionUnlocked();
      return;
    }
  }

  const extensionId = chrome.runtime.id;
  let rules: chrome.declarativeNetRequest.Rule[];

  if (session.mode === "lockdown") {
    rules = buildLockdownRules(
      session.whitelist_snapshot,
      temporaryAllows.map((entry) => entry.domain),
      extensionId
    );
  } else {
    rules = buildRules(
      session.blocklist_snapshot,
      session.whitelist_snapshot,
      temporaryAllows.map((entry) => entry.domain),
      extensionId
    );
  }

  await updateBlockingRules(rules);

  // Schedule alarm for session expiry. Scheduled sessions track the live
  // schedule boundary; manual sessions count down from started_at.
  let remainingSec: number;
  if (session.scheduled_schedule_id && currentSchedule?.id === session.scheduled_schedule_id) {
    const end = getScheduleBoundary(currentSchedule, "end_time", new Date());
    remainingSec = end ? Math.max(1, Math.ceil((end.getTime() - Date.now()) / 1000)) : 1;
    chrome.alarms.create(ALARM_SESSION_EXPIRY, {
      when: Date.now() + remainingSec * 1000,
    });
  } else {
    const isMirror = session.id.startsWith(NATIVE_MIRROR_ID_PREFIX);
    const remaining = session.planned_duration_sec - elapsed;
    if (isMirror && remaining <= 0) {
      // Lease has expired; do not schedule a fast busy-loop alarm.
      // The periodic native sync alarm (every 1 min) or next popup open handles cleanup.
      remainingSec = 0;
    } else {
      remainingSec = Math.max(1, remaining);
      chrome.alarms.create(ALARM_SESSION_EXPIRY, {
        when: Date.now() + remainingSec * 1000,
      });
    }
  }

  console.log(
    `[FocusBlocker] Session active (${session.mode}). Expires in ${Math.round(remainingSec / 60)}m.`
  );
}

// ── Popup-driven session mutations ───────────────────────────────────────────
//
// The popup no longer mutates active_session/history directly. Every mutation
// runs inside the mutation lock here, so rapid clicks and expiry alarms
// serialize instead of racing read-modify-write updates.

export async function startSession(
  mode: ActiveSessionRecord["mode"],
  duration_minutes: number,
  preset_id?: string
): Promise<null> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (active) {
      throw new Error("A session is already active");
    }
    if (!Number.isFinite(duration_minutes) || duration_minutes <= 0) {
      throw new Error("Enter a valid number of minutes.");
    }

    await clearSessionScopedEphemera();

    const blocklist = ((await storageGet("blocklist")) ?? []).map((d) => d.domain);
    const whitelist = ((await storageGet("whitelist")) ?? []).map((d) => d.domain);
    const settings = await getSettingsUnlocked();

    const newSession: ActiveSessionRecord = {
      id: Math.random().toString(36).substring(2, 11),
      preset_id: preset_id ?? null,
      mode,
      started_at: new Date().toISOString(),
      ended_at: null,
      planned_duration_sec: duration_minutes * 60,
      status: "active",
      blocklist_snapshot: blocklist,
      whitelist_snapshot: whitelist,
      challenge_settings: challengeSnapshot(settings),
      temp_allow_count: 0,
      temporary_allows: [],
    };

    // The rules go in first, and the install is confirmed, before the session is
    // recorded as running. The reverse order left a session marked active with no
    // rules behind it whenever Chrome rejected the batch, and the rejection was
    // swallowed by the reconcile pass, so the whole session blocked nothing while
    // the popup reported it as live (FB-SEC-011).
    const allowDomains = (await getActiveTemporaryAllows()).map((entry) => entry.domain);
    const extensionId = chrome.runtime.id;
    const rules =
      mode === "lockdown"
        ? buildLockdownRules(whitelist, allowDomains, extensionId)
        : buildRules(blocklist, whitelist, allowDomains, extensionId);

    try {
      await updateBlockingRules(rules);
      const installed = await chrome.declarativeNetRequest.getDynamicRules();
      if (installed.length < rules.length) {
        throw new Error(
          `Chrome accepted ${installed.length} of ${rules.length} blocking rules`
        );
      }
    } catch (error) {
      // A partial rule set must not outlive the failed start.
      await clearAllRules().catch(() => undefined);
      throw new Error(
        `Blocking rules could not be installed, so the session was not started: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    await storageSet("active_session", newSession);
    await applyBlockingStateUnlocked();
    return null;
  });
}

export async function stopSession(passToken?: string): Promise<null> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (active) {
      if (mirrorSession(active)) {
        // Ending the desktop session from Chrome would be a free bypass of the
        // desktop app's stop challenge. Clear the challenge this stop started so
        // the popup does not get stuck re-showing it.
        await setIfChanged("active_challenge", null);
        await setIfChanged("stop_pass", null);
        throw new Error("This session was started in the Focus Block app. End it there.");
      }

      const challengeSettings = await getEffectiveChallengeSettings(active);
      if (shouldTriggerStopChallenge(active.mode, challengeSettings)) {
        const stopPass = await storageGet("stop_pass");
        const now = Date.now();
        const valid =
          typeof passToken === "string" &&
          passToken.length > 0 &&
          Boolean(stopPass) &&
          !stopPass!.used &&
          stopPass!.token === passToken &&
          stopPass!.session_id === active.id &&
          now <= stopPass!.expires_at;

        if (!valid) {
          if (
            stopPass &&
            (stopPass.used || stopPass.session_id !== active.id || now > stopPass.expires_at)
          ) {
            await setIfChanged("stop_pass", null);
          }
          throw new Error("A valid stop challenge pass is required to end this session.");
        }
        await storageSet("stop_pass", { ...stopPass!, used: true });
      }

      if (active.scheduled_schedule_id) {
        const schedules = (await storageGet("schedules")) ?? [];
        const schedule = schedules.find((item) => item.id === active.scheduled_schedule_id);
        const endMinutes = schedule ? timeToMinutes(schedule.end_time) : null;
        await setIfChanged(
          "schedule_suppressed_until",
          computeScheduleSuppression(endMinutes, active.planned_duration_sec, new Date())
        );
      }

      // The one shared finalize transition; expiry uses it with "completed".
      await finalizeActiveSession("stopped");
      await applyBlockingStateUnlocked();
    }
    return null;
  });
}

// ── Worker-owned challenges, temporary allows, schedules & settings ──────────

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

export async function mintChallenge(): Promise<ActiveChallenge> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (!active || active.status !== "active") {
      throw new Error("No active session.");
    }
    if (mirrorSession(active)) {
      throw new Error("This session was started in the Focus Block app. End it there.");
    }
    const challengeSettings = await getEffectiveChallengeSettings(active);
    if (!shouldTriggerStopChallenge(active.mode, challengeSettings)) {
      throw new Error("No stop challenge is required for this session.");
    }

    const now = Date.now();
    const existing = await storageGet("active_challenge");
    if (
      existing &&
      existing.status === "pending" &&
      existing.session_id === active.id &&
      existing.expires_at > now
    ) {
      return existing;
    }

    let challengeType = challengeSettings.stop_challenge;
    if (challengeType === "random") {
      challengeType = CHALLENGE_TYPES[Math.floor(Math.random() * CHALLENGE_TYPES.length)];
    }
    if (!CHALLENGE_TYPES.includes(challengeType as (typeof CHALLENGE_TYPES)[number])) {
      throw new Error("Unsupported stop challenge type.");
    }

    const challenge: ActiveChallenge = {
      id: generateToken(),
      session_id: active.id,
      type: challengeType,
      status: "pending",
      minted_at: now,
      expires_at: now + CHALLENGE_TTL_MS,
      ...(challengeType === "countdown"
        ? { countdown_duration_sec: challengeSettings.challenge_countdown_duration || 30 }
        : {}),
    };
    await storageSet("active_challenge", challenge);
    await setIfChanged("stop_pass", null);
    return challenge;
  });
}

function isValidReflectionText(text: string): boolean {
  if (text.length < 80 || text.length > 400) return false;
  if (/(.)\1{3,}/.test(text)) return false;
  const words = text.toLowerCase().split(/\s+/).filter((w) => w.length > 0);
  if (words.length < 15) return false;
  return new Set(words).size / words.length >= 0.5;
}

function verifyChallengeProof(challenge: ActiveChallenge, proof: ChallengeProof | undefined): void {
  if (!proof || typeof proof !== "object") {
    throw new Error("Challenge completion proof is required.");
  }

  if (proof.type === "bypass") {
    if (typeof proof.clicks !== "number" || proof.clicks < 5) {
      throw new Error("Challenge bypass requirements not met.");
    }
    return;
  }

  if (proof.type !== challenge.type) {
    throw new Error("Challenge proof type does not match active challenge.");
  }

  switch (proof.type) {
    case "countdown": {
      const waitMs = (challenge.countdown_duration_sec ?? 30) * 1000;
      if (Date.now() < challenge.minted_at + waitMs) {
        throw new Error("Countdown challenge is not finished yet.");
      }
      return;
    }
    case "typing": {
      if (typeof proof.text !== "string" || proof.text !== TYPING_CHALLENGE_TEXT) {
        throw new Error("Typing challenge text does not match.");
      }
      return;
    }
    case "reflection": {
      if (typeof proof.text !== "string" || !isValidReflectionText(proof.text)) {
        throw new Error("Reflection challenge requirements are not met.");
      }
      return;
    }
    case "pattern": {
      const valid =
        Array.isArray(proof.sequence) &&
        proof.sequence.length === 10 &&
        proof.sequence.every((n) => Number.isInteger(n) && n >= 0 && n <= 8);
      if (!valid) {
        throw new Error("Pattern challenge is not completed.");
      }
      return;
    }
    case "math": {
      const valid =
        Array.isArray(proof.answers) &&
        proof.answers.length === 3 &&
        proof.answers.every((item) => {
          if (!item || typeof item !== "object") return false;
          if (!Number.isInteger(item.a) || !Number.isInteger(item.b) || !Number.isInteger(item.answer)) {
            return false;
          }
          if (item.op === "mul") {
            return item.a >= 10 && item.a <= 99 && item.b >= 2 && item.b <= 9 && item.answer === item.a * item.b;
          }
          if (item.op === "sub") {
            return item.a >= 100 && item.a <= 999 && item.b >= 10 && item.b <= 99 && item.answer === item.a - item.b;
          }
          return false;
        });
      if (!valid) {
        throw new Error("Math challenge answers are incorrect.");
      }
      return;
    }
  }
}

export async function verifyChallenge(proof: ChallengeProof): Promise<StopPassView> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (!active || active.status !== "active") {
      throw new Error("No active session.");
    }
    if (mirrorSession(active)) {
      throw new Error("This session was started in the Focus Block app. End it there.");
    }

    const challenge = await storageGet("active_challenge");
    if (!challenge || challenge.status !== "pending") {
      throw new Error("No pending stop challenge. Start the stop challenge first.");
    }
    if (challenge.session_id !== active.id) {
      await setIfChanged("active_challenge", null);
      throw new Error("Stop challenge belongs to a different session.");
    }
    const now = Date.now();
    if (now > challenge.expires_at) {
      await setIfChanged("active_challenge", null);
      throw new Error("Stop challenge expired. Please try again.");
    }

    verifyChallengeProof(challenge, proof);

    await storageSet("active_challenge", { ...challenge, status: "passed" });
    const pass: StopPassRecord = {
      token: generateSecretToken(),
      session_id: active.id,
      challenge_id: challenge.id,
      issued_at: now,
      expires_at: now + STOP_PASS_TTL_MS,
      used: false,
    };
    await storageSet("stop_pass", pass);

    return {
      token: pass.token,
      session_id: pass.session_id,
      expires_at: pass.expires_at,
    };
  });
}

export async function cancelChallenge(): Promise<null> {
  return withLock(async () => {
    await setIfChanged("active_challenge", null);
    await setIfChanged("stop_pass", null);
    return null;
  });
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

export function computeTemporaryAllowWaitSec(usedCount: number): number {
  const clamped = Math.max(0, Math.floor(usedCount));
  return Math.min(
    TEMP_ALLOW_WAIT_CEILING_SEC,
    TEMP_ALLOW_WAIT_BASE_SEC + clamped * TEMP_ALLOW_WAIT_STEP_SEC
  );
}

export function validateTemporaryAllowDuration(
  value: number,
  unit: TemporaryAllowUnit
): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error("Choose a whole-number duration of at least 1.");
  }
  switch (unit) {
    case "seconds":
      if (value > 60) throw new Error("Seconds duration must be between 1 and 60.");
      return value;
    case "minutes":
      if (value > 60) throw new Error("Minutes duration must be between 1 and 60.");
      return value * 60;
    case "hours":
      if (value > 24) throw new Error("Hours duration must be between 1 and 24.");
      return value * 3600;
    default:
      throw new Error("Choose seconds, minutes, or hours.");
  }
}

export function normalizeDomainInput(input: string): string | null {
  let str = input.trim().toLowerCase();
  if (!str) return null;

  if (str.startsWith("*")) {
    const matchText = str.slice(1).trim();
    if (!isValidStoredDomain(`*${matchText}`)) return null;
    return `*${matchText}`;
  }

  if (str.startsWith("http://")) str = str.slice(7);
  else if (str.startsWith("https://")) str = str.slice(8);

  const slashIndex = str.indexOf("/");
  if (slashIndex !== -1) str = str.slice(0, slashIndex);
  const queryIndex = str.indexOf("?");
  if (queryIndex !== -1) str = str.slice(0, queryIndex);
  const hashIndex = str.indexOf("#");
  if (hashIndex !== -1) str = str.slice(0, hashIndex);
  const colonIndex = str.indexOf(":");
  if (colonIndex !== -1) str = str.slice(0, colonIndex);
  if (str.startsWith("www.")) str = str.slice(4);

  if (!isValidStoredDomain(str)) return null;
  return str;
}

function activeSessionUsedAllowCount(session: ActiveSessionRecord): number {
  return session.temp_allow_count ?? session.temporary_allows?.length ?? 0;
}

export async function listTemporaryAllows(): Promise<TemporaryAllowRecord[]> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (!active || active.status !== "active") {
      await setIfChanged("temporary_allowlist", []);
      await chrome.alarms.clear(ALARM_TEMP_ALLOW_EXPIRY);
      return [];
    }
    const before = ((await storageGet("temporary_allowlist")) ?? []).length;
    const entries = await getActiveTemporaryAllows();
    if (entries.length !== before) {
      await applyBlockingStateUnlocked();
    }
    return entries;
  });
}

export async function prepareTemporaryAllow(): Promise<TemporaryAllowPrepareResult> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (!active || active.status !== "active") {
      throw new Error("Start a focus session before adding a temporary allow.");
    }
    if (mirrorSession(active)) {
      throw new Error("This session was started in the Focus Block app. Manage temporary allows there.");
    }

    const usedCount = activeSessionUsedAllowCount(active);
    if (usedCount >= MAX_TEMPORARY_ALLOWS_PER_SESSION) {
      throw new Error(
        `Temporary allow limit reached (${usedCount} of ${MAX_TEMPORARY_ALLOWS_PER_SESSION} used in this session). Stop the session to make more changes.`
      );
    }

    const waitSec = computeTemporaryAllowWaitSec(usedCount);
    const now = Date.now();
    const attempt: PendingTempAllowAttempt = {
      id: generateToken(),
      session_id: active.id,
      wait_sec: waitSec,
      created_at: now,
      ready_at: now + waitSec * 1000,
      expires_at: now + waitSec * 1000 + TEMP_ALLOW_ATTEMPT_TTL_MS,
    };
    await storageSet("pending_temp_allow", attempt);

    return {
      attempt_id: attempt.id,
      wait_sec: waitSec,
      ready_at: attempt.ready_at,
      used_count: usedCount,
      max_count: MAX_TEMPORARY_ALLOWS_PER_SESSION,
      remaining_count: MAX_TEMPORARY_ALLOWS_PER_SESSION - usedCount,
    };
  });
}

export async function addTemporaryAllow(params: {
  domain: string;
  duration_value: number;
  duration_unit: TemporaryAllowUnit;
  reason: string;
  attempt_id: string;
}): Promise<TemporaryAllowRecord> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (!active || active.status !== "active") {
      throw new Error("Start a focus session before adding a temporary allow.");
    }
    if (mirrorSession(active)) {
      throw new Error("This session was started in the Focus Block app. Manage temporary allows there.");
    }

    const usedCount = activeSessionUsedAllowCount(active);
    if (usedCount >= MAX_TEMPORARY_ALLOWS_PER_SESSION) {
      throw new Error(
        `Temporary allow limit reached (${usedCount} of ${MAX_TEMPORARY_ALLOWS_PER_SESSION} used in this session). Stop the session to make more changes.`
      );
    }

    const attempt = await storageGet("pending_temp_allow");
    if (
      !attempt ||
      attempt.session_id !== active.id ||
      typeof params.attempt_id !== "string" ||
      attempt.id !== params.attempt_id
    ) {
      throw new Error("Temporary allow wait must be started and completed before adding a site.");
    }

    const now = Date.now();
    if (now > attempt.expires_at) {
      await setIfChanged("pending_temp_allow", null);
      throw new Error("Temporary allow attempt expired. Start the wait again.");
    }
    if (now < attempt.ready_at) {
      const remaining = Math.ceil((attempt.ready_at - now) / 1000);
      throw new Error(`Wait ${remaining}s more before adding a temporary allow.`);
    }

    const norm = typeof params.domain === "string" ? normalizeDomainInput(params.domain) : null;
    if (!norm) {
      throw new Error("Enter a valid site or wildcard such as *game.");
    }

    const reason = typeof params.reason === "string" ? params.reason.trim() : "";
    if (!reason) {
      throw new Error("Enter a written reason for this temporary allow.");
    }
    if (reason.length > 500) {
      throw new Error("Reason must be 500 characters or fewer.");
    }

    const durationSec = validateTemporaryAllowDuration(params.duration_value, params.duration_unit);
    const sessionEndMs = Date.parse(active.started_at) + active.planned_duration_sec * 1000;
    const requestedExpiresAt = now + durationSec * 1000;
    const expiresAt =
      Number.isFinite(sessionEndMs) && sessionEndMs > now
        ? Math.min(requestedExpiresAt, sessionEndMs)
        : requestedExpiresAt;

    const currentActive = await getActiveTemporaryAllows();
    const createdAt = new Date(now).toISOString();
    const entry: TemporaryAllowRecord = {
      id: `temp-${now}-${generateToken().slice(0, 8)}`,
      domain: norm,
      reason,
      created_at: createdAt,
      duration_sec: durationSec,
      expires_at: expiresAt,
    };

    const existingLogs = Array.isArray(active.temporary_allows) ? active.temporary_allows : [];
    const updatedSession: ActiveSessionRecord = {
      ...active,
      temp_allow_count: usedCount + 1,
      temporary_allows: [
        ...existingLogs,
        {
          id: entry.id,
          domain: norm,
          reason,
          granted_at: createdAt,
          duration_sec: durationSec,
        },
      ],
    };

    await storageSet("active_session", updatedSession);
    await storageSet("temporary_allowlist", [...currentActive, entry]);
    await setIfChanged("pending_temp_allow", null);
    await applyBlockingStateUnlocked();
    return entry;
  });
}

export async function removeTemporaryAllow(id: string): Promise<null> {
  return withLock(async () => {
    if (typeof id !== "string" || !id) {
      throw new Error("Missing temporary allow id.");
    }
    const entries = (await storageGet("temporary_allowlist")) ?? [];
    await storageSet(
      "temporary_allowlist",
      entries.filter((entry) => entry.id !== id)
    );
    await applyBlockingStateUnlocked();
    return null;
  });
}

// ── Schedule CRUD (worker-owned) ─────────────────────────────────────────────

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

function isDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function normalizeDays(days: number[]): number[] {
  return [...new Set(days.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
}

function dateRangesOverlap(firstEndsOn: string | null | undefined, secondEndsOn: string | null): boolean {
  const today = localDateKey(new Date());
  const first = firstEndsOn ?? null;
  return (first === null || first >= today) && (secondEndsOn === null || secondEndsOn >= today);
}

function validateScheduleInput(
  startTime: string,
  endTime: string,
  daysOfWeek: number[],
  endsOn: string | null,
  existingSchedules: Schedule[],
  excludedId?: string
): { days: number[]; endsOn: string | null } {
  const start = timeToMinutes(startTime);
  const end = timeToMinutes(endTime);
  if (start === null || end === null) throw new Error("Enter valid start and end times.");
  if (start >= end) throw new Error("End time must be after start time.");

  const days = normalizeDays(daysOfWeek);
  if (days.length === 0) throw new Error("Choose at least one day.");

  if (endsOn !== null) {
    if (!isDateKey(endsOn)) throw new Error("Choose a valid end date.");
    if (endsOn < localDateKey(new Date())) throw new Error("End date cannot be in the past.");
  }

  const overlap = existingSchedules.find((schedule) => {
    if (schedule.id === excludedId) return false;
    const existingStart = timeToMinutes(schedule.start_time);
    const existingEnd = timeToMinutes(schedule.end_time);
    return (
      existingStart !== null &&
      existingEnd !== null &&
      start < existingEnd &&
      end > existingStart &&
      scheduleDays(schedule).some((day) => days.includes(day)) &&
      dateRangesOverlap(schedule.ends_on, endsOn)
    );
  });

  if (overlap) {
    throw new Error(`Schedule overlaps with ${overlap.start_time}–${overlap.end_time} on one or more selected days.`);
  }

  return { days, endsOn };
}

export async function createSchedule(params: {
  start_time: string;
  end_time: string;
  mode: "blocklist" | "lockdown";
  days_of_week?: number[];
  ends_on?: string | null;
}): Promise<Schedule> {
  return withLock(async () => {
    const schedules = (await storageGet("schedules")) ?? [];
    const { days, endsOn } = validateScheduleInput(
      params.start_time,
      params.end_time,
      params.days_of_week ?? ALL_DAYS,
      params.ends_on ?? null,
      schedules
    );

    const schedule: Schedule = {
      id: `schedule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      start_time: params.start_time,
      end_time: params.end_time,
      mode: params.mode === "lockdown" ? "lockdown" : "blocklist",
      days_of_week: days,
      ends_on: endsOn,
    };

    const active = await storageGet("active_session");
    if (active && active.status === "active" && getCurrentSchedule([schedule]) !== null) {
      throw new Error(
        "Cannot create an immediately active schedule while a focus session is running. Stop the session first."
      );
    }

    await storageSet("schedules", [...schedules, schedule]);
    await applyBlockingStateUnlocked();
    return schedule;
  });
}

export async function updateSchedule(params: {
  id: string;
  start_time: string;
  end_time: string;
  mode: "blocklist" | "lockdown";
  days_of_week: number[];
  ends_on: string | null;
}): Promise<Schedule> {
  return withLock(async () => {
    const schedules = (await storageGet("schedules")) ?? [];
    if (!schedules.some((schedule) => schedule.id === params.id)) {
      throw new Error("Schedule no longer exists.");
    }

    const active = await storageGet("active_session");
    if (active && active.status === "active" && active.scheduled_schedule_id === params.id) {
      throw new Error("Cannot edit this schedule while its session is active. Stop the session first.");
    }

    const { days, endsOn } = validateScheduleInput(
      params.start_time,
      params.end_time,
      params.days_of_week,
      params.ends_on,
      schedules,
      params.id
    );

    const updated: Schedule = {
      id: params.id,
      start_time: params.start_time,
      end_time: params.end_time,
      mode: params.mode === "lockdown" ? "lockdown" : "blocklist",
      days_of_week: days,
      ends_on: endsOn,
    };

    if (active && active.status === "active" && getCurrentSchedule([updated]) !== null) {
      throw new Error(
        "Cannot move a schedule into an active window while a focus session is running. Stop the session first."
      );
    }

    await storageSet(
      "schedules",
      schedules.map((schedule) => (schedule.id === params.id ? updated : schedule))
    );
    await applyBlockingStateUnlocked();
    return updated;
  });
}

export async function deleteSchedule(id: string): Promise<null> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (active && active.status === "active" && active.scheduled_schedule_id === id) {
      throw new Error("Cannot delete this schedule while its session is active. Stop the session first.");
    }

    const schedules = (await storageGet("schedules")) ?? [];
    await storageSet(
      "schedules",
      schedules.filter((schedule) => schedule.id !== id)
    );
    await applyBlockingStateUnlocked();
    return null;
  });
}

// ── Settings, History & Sync-error (worker-owned) ────────────────────────────

export async function updateSettings(input: Partial<SettingsRecord>): Promise<SettingsRecord> {
  return withLock(async () => {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid settings payload.");
    }
    const current = await getSettingsUnlocked();
    const stopChallenge =
      typeof input.stop_challenge === "string" ? input.stop_challenge : current.stop_challenge;
    if (!VALID_STOP_CHALLENGES.includes(stopChallenge as (typeof VALID_STOP_CHALLENGES)[number])) {
      throw new Error("Unsupported stop challenge type.");
    }
    const countdownDuration =
      input.challenge_countdown_duration !== undefined
        ? input.challenge_countdown_duration
        : current.challenge_countdown_duration;
    if (!Number.isInteger(countdownDuration) || countdownDuration < 1 || countdownDuration > 3600) {
      throw new Error("Choose a valid countdown duration.");
    }

    const next: SettingsRecord = {
      auto_start: typeof input.auto_start === "boolean" ? input.auto_start : current.auto_start,
      block_windows_services:
        typeof input.block_windows_services === "boolean"
          ? input.block_windows_services
          : current.block_windows_services,
      stop_challenge: stopChallenge,
      stop_challenge_lockdown:
        typeof input.stop_challenge_lockdown === "boolean"
          ? input.stop_challenge_lockdown
          : current.stop_challenge_lockdown,
      stop_challenge_focus:
        typeof input.stop_challenge_focus === "boolean"
          ? input.stop_challenge_focus
          : current.stop_challenge_focus,
      challenge_countdown_duration: countdownDuration,
      challenge_countdown_breathing:
        typeof input.challenge_countdown_breathing === "boolean"
          ? input.challenge_countdown_breathing
          : current.challenge_countdown_breathing,
    };

    const active = await storageGet("active_session");
    if (active && active.status === "active") {
      const challengeChanged =
        next.stop_challenge !== current.stop_challenge ||
        next.stop_challenge_lockdown !== current.stop_challenge_lockdown ||
        next.stop_challenge_focus !== current.stop_challenge_focus ||
        next.challenge_countdown_duration !== current.challenge_countdown_duration ||
        next.challenge_countdown_breathing !== current.challenge_countdown_breathing;
      if (challengeChanged) {
        throw new Error(
          "Cannot change stop challenge settings while a focus session is active. Stop the session first."
        );
      }
    }

    await storageSet("settings", next);
    return next;
  });
}

export async function clearHistory(): Promise<null> {
  return withLock(async () => {
    await storageSet("history", []);
    return null;
  });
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

interface BackgroundResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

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

async function dispatchServiceRequest(request: Record<string, unknown>): Promise<NativeServiceResponse> {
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
      return { cmd: "RemoveBlocklistDomain", data: { domain: action.domain, client_ts: action.timestamp } };
    case "add_whitelist":
      return { cmd: "AddWhitelist", data: { domain: action.domain, client_ts: action.timestamp } };
    case "remove_whitelist":
      return { cmd: "RemoveWhitelistDomain", data: { domain: action.domain, client_ts: action.timestamp } };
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
        await requestReconcile();
        throw new Error(failed.message);
      }
    } finally {
      currentFlushPromise = null;
    }
  })();

  return currentFlushPromise;
}

interface SiteListMutation {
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
  const blocklist = message.type === "list:add-blocklist" || message.type === "list:remove-blocklist";
  const whitelist = message.type === "list:add-whitelist" || message.type === "list:remove-whitelist";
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

async function handleBackgroundMessage(message: unknown): Promise<unknown> {
  const request = message as {
    type?: string;
    mode?: string;
    duration_minutes?: number;
    preset_id?: string;
    pass_token?: string;
    proof?: ChallengeProof;
    policy?: NativePolicy;
    domain?: string;
    id?: number | string;
    duration_value?: number;
    duration_unit?: TemporaryAllowUnit;
    reason?: string;
    attempt_id?: string;
    start_time?: string;
    end_time?: string;
    days_of_week?: number[];
    ends_on?: string | null;
    settings?: Partial<SettingsRecord>;
  };
  switch (request?.type) {
    case "session:start":
      return startSession(
        request.mode === "lockdown" ? "lockdown" : "blocklist",
        typeof request.duration_minutes === "number" ? request.duration_minutes : 0,
        request.preset_id
      );
    case "session:stop":
      return stopSession(request.pass_token);
    case "session:expire":
      return expireSession().then(() => null);
    case "challenge:mint":
      return mintChallenge();
    case "challenge:verify":
      return verifyChallenge(request.proof as ChallengeProof);
    case "challenge:cancel":
      return cancelChallenge();
    case "tempAllow:list":
      return listTemporaryAllows();
    case "tempAllow:prepare":
      return prepareTemporaryAllow();
    case "tempAllow:add":
      return addTemporaryAllow({
        domain: String(request.domain ?? ""),
        duration_value: Number(request.duration_value),
        duration_unit: request.duration_unit as TemporaryAllowUnit,
        reason: String(request.reason ?? ""),
        attempt_id: String(request.attempt_id ?? ""),
      });
    case "tempAllow:remove":
      return removeTemporaryAllow(String(request.id ?? ""));
    case "schedule:create":
      return createSchedule({
        start_time: String(request.start_time ?? ""),
        end_time: String(request.end_time ?? ""),
        mode: request.mode === "lockdown" ? "lockdown" : "blocklist",
        days_of_week: Array.isArray(request.days_of_week) ? request.days_of_week : undefined,
        ends_on: request.ends_on ?? null,
      });
    case "schedule:update":
      return updateSchedule({
        id: String(request.id ?? ""),
        start_time: String(request.start_time ?? ""),
        end_time: String(request.end_time ?? ""),
        mode: request.mode === "lockdown" ? "lockdown" : "blocklist",
        days_of_week: Array.isArray(request.days_of_week) ? request.days_of_week : [],
        ends_on: request.ends_on ?? null,
      });
    case "schedule:delete":
      return deleteSchedule(String(request.id ?? ""));
    case "settings:update":
      return updateSettings(request.settings ?? {});
    case "history:clear":
      return clearHistory();
    case "sync:take-error":
      return takeSyncError();
    case "native:check":
      return checkNativePolicy();
    case "native:policy":
      // Test/mock bridge: lets a simulated desktop service push a snapshot
      // through the same reconciliation path a real native port uses.
      return syncNativePolicy(request.policy as NativePolicy).then(() => null);
    case "list:add-blocklist":
    case "list:remove-blocklist":
    case "list:add-whitelist":
    case "list:remove-whitelist":
      return mutateSiteList({
        type: request.type,
        domain: request.domain,
        id: typeof request.id === "number" ? request.id : undefined,
      });
    default:
      throw new Error(`Unknown background message type`);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Disallow messages from external extensions or untrusted web contexts
  if (sender.id && sender.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: "Unauthorized sender" });
    return false;
  }

  handleBackgroundMessage(message)
    .then((result) => {
      const response: BackgroundResponse = { ok: true, result };
      sendResponse(response);
    })
    .catch((error: unknown) => {
      const response: BackgroundResponse = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      sendResponse(response);
    });
  return true; // async sendResponse
});

// ── Desktop policy mirror ────────────────────────────────────────────────────

const NATIVE_HOST_NAME = "com.focusblock.bridge";

/**
 * Sessions the desktop service started are mirrored into the popup slot so the
 * same DNR rules apply in Chrome. The id prefix is how every writer tells a
 * mirrored session apart from one the user started in the popup.
 */
export const NATIVE_MIRROR_ID_PREFIX = "service-sync-";

/**
 * A mirrored session is refreshed every minute. If the refresh stops arriving
 * (desktop app quit, service uninstalled) the mirror expires on its own instead
 * of blocking Chrome forever. The same grace covers desktop sessions that have
 * no planned end, because the extension cannot represent "no duration".
 */
const NATIVE_MIRROR_REFRESH_GRACE_SEC = 600;

interface NativePolicy {
  active?: boolean;
  mode?: "blocklist" | "lockdown" | null;
  blocklist?: string[];
  whitelist?: string[];
  expires_at?: string | null;
  error?: string;
}

function mirrorSession(
  session: ActiveSessionRecord | null | undefined
): ActiveSessionRecord | null {
  // A stray or corrupt record (an old schema, a half-written value) must read as
  // "not a mirror" instead of throwing: every reconcile pass calls this, so a
  // throw here would take down the whole pass and leave Chrome unblocked.
  if (!session || typeof session.id !== "string") return null;
  return session.id.startsWith(NATIVE_MIRROR_ID_PREFIX) ? session : null;
}

/**
 * Drops the mirror without archiving anything: the session it mirrors already
 * lives in the service database, so inventing an extension history row would
 * double-count it. Any stop challenge shown for it ends with it.
 */
async function clearMirror(): Promise<void> {
  await storageSet("active_session", null);
  await setIfChanged("mirror_unverified_since", null);
  await clearSessionScopedEphemera();
}

/** True once a mirror's keep-alive lease has run out; the desktop may be gone. */
function mirrorLeaseExpired(mirror: ActiveSessionRecord): boolean {
  const elapsed = Math.floor((Date.now() - new Date(mirror.started_at).getTime()) / 1000);
  return elapsed >= mirror.planned_duration_sec;
}

/**
 * How long a mirror may keep blocking while the native host cannot be reached.
 * Long enough to ride out a service restart or a wake-from-sleep, short enough
 * that an uninstalled or wedged service cannot block Chrome forever.
 */
const NATIVE_MIRROR_MAX_UNVERIFIED_SEC = 600;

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
async function renewMirrorLeaseIfExpired(force = false): Promise<void> {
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
    await applyBlockingStateUnlocked();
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

function mirrorFromPolicy(policy: NativePolicy): ActiveSessionRecord {
  const startedAt = new Date();
  return {
    id: NATIVE_MIRROR_ID_PREFIX + startedAt.getTime(),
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
      const currentBlocklist: { id: number; domain: string }[] = (await storageGet("blocklist")) ?? [];
      const currentWhitelist: { id: number; domain: string }[] = (await storageGet("whitelist")) ?? [];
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

    if (!policy.active || !policy.mode) {
      if (!mirror) return;
      await clearMirror();
      await applyBlockingStateUnlocked();
      return;
    }

    const blocklist = Array.isArray(policy.blocklist) ? policy.blocklist : [];
    const whitelist = Array.isArray(policy.whitelist) ? policy.whitelist : [];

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
      const refreshed: ActiveSessionRecord = {
        ...mirror,
        mode: policy.mode === "lockdown" ? "lockdown" : "blocklist",
        planned_duration_sec: planned,
        blocklist_snapshot: blocklist,
        whitelist_snapshot: whitelist,
        ends_at: endsAt,
      };
      await storageSet("active_session", refreshed);
      await applyBlockingStateUnlocked();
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
    await storageSet("active_session", mirrorFromPolicy(policy));
    await applyBlockingStateUnlocked();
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
const ALARM_NATIVE_RECONNECT = "focus_native_reconnect";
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

// ── Event listeners & worker lifecycle ────────────────────────────────────────

export function ensureSyncAlarm(): void {
  if (typeof chrome === "undefined" || !chrome.alarms?.get) return;
  chrome.alarms.get(ALARM_NATIVE_SYNC, (alarm) => {
    const _err = chrome.runtime.lastError;
    if (!alarm) {
      chrome.alarms.create(ALARM_NATIVE_SYNC, { periodInMinutes: 1 });
    }
  });
}
ensureSyncAlarm();
// Opened at module scope so a worker that was suspended reconnects the moment
// Chrome revives it for any reason, before it handles the event that woke it.
connectNativePolicyPort();

// On install / update
chrome.runtime.onInstalled.addListener(() => {
  console.log("[FocusBlocker] Extension installed/updated. Applying state.");
  chrome.alarms.create(ALARM_NATIVE_SYNC, { periodInMinutes: 1 });
  connectNativePolicyPort();
  void refreshNativePolicy();
  void requestReconcile();
});

// On browser startup (service worker restarts)
chrome.runtime.onStartup.addListener(() => {
  console.log("[FocusBlocker] Browser started. Applying state.");
  chrome.alarms.create(ALARM_NATIVE_SYNC, { periodInMinutes: 1 });
  connectNativePolicyPort();
  void refreshNativePolicy();
  void requestReconcile();
});

// React to storage changes (popup writes to storage → service worker reacts)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;

  const relevantKeys = ["active_session", "blocklist", "whitelist", "temporary_allowlist", "schedules"];
  const hasRelevantChange = relevantKeys.some((k) => k in changes);
  if (!hasRelevantChange) return;

  console.log("[FocusBlocker] Storage changed:", Object.keys(changes));
  void requestReconcile();
});

// Alarm fires when session should expire
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_SESSION_EXPIRY) {
    console.log("[FocusBlocker] Session expiry alarm fired.");
    void requestReconcile();
  }
  if (alarm.name === ALARM_SCHEDULE_BOUNDARY) {
    console.log("[FocusBlocker] Schedule boundary alarm fired.");
    void requestReconcile();
  }
  if (alarm.name === ALARM_TEMP_ALLOW_EXPIRY) {
    console.log("[FocusBlocker] Temporary allow expired.");
    void requestReconcile();
  }
  if (alarm.name === ALARM_NATIVE_SYNC) {
    connectNativePolicyPort();
    void refreshNativePolicy();
    void flushPendingSyncActions().catch(() => undefined);
  }
  if (alarm.name === ALARM_NATIVE_RECONNECT) {
    connectNativePolicyPort();
    void refreshNativePolicy();
    void flushPendingSyncActions().catch(() => undefined);
  }
});
