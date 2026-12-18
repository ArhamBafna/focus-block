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

import { isValidStoredDomain } from "@shared";
import {
  shouldTriggerStopChallenge,
  type ActiveChallenge,
  type ActiveSessionRecord,
  type ArchivedOutcome,
  type ArchivedSessionRecord,
  type DesktopMirrorActiveSessionRecord,
  type ManualActiveSessionRecord,
  type PendingSyncAction,
  type PendingTempAllowAttempt,
  type Schedule,
  type ScheduledActiveSessionRecord,
  type SessionChallengeSnapshot,
  type SettingsRecord,
  type StopPassRecord,
  type StorageData,
  type TemporaryAllowRecord,
} from "../shared/storage-types";
import {
  cancelChallenge,
  mintChallenge,
  verifyChallenge,
  type ChallengeProof,
  type StopPassView,
} from "./challenges";
import { addDomainRules, buildLockdownRules, buildRules } from "./rules";
import {
  computeScheduleSuppression,
  createSchedule,
  deleteSchedule,
  getCurrentSchedule,
  getScheduleBoundary,
  scheduleOverlapsSession,
  scheduleRunsOn,
  updateSchedule,
} from "./schedules";
import {
  applyBlockingState,
  applyBlockingStateUnlocked,
  clearHistory,
  expireSessionUnlocked,
  migrateStrayActiveSession,
  startSession,
  stopSession,
  updateSettings,
} from "./session";
import {
  ALARM_NATIVE_RECONNECT,
  ALARM_NATIVE_SYNC,
  ALARM_SCHEDULE_BOUNDARY,
  ALARM_SESSION_EXPIRY,
  ALARM_TEMP_ALLOW_EXPIRY,
  CHALLENGE_TYPES,
  DEFAULT_SETTINGS,
  MAX_STORED_LIST_ENTRIES,
  TYPING_CHALLENGE_TEXT,
  registerReconcileHandlers,
  withLock,
} from "./storage";
import {
  checkNativePolicy,
  connectNativePolicyPort,
  ensureSyncAlarm,
  flushPendingSyncActions,
  mirrorPlannedDuration,
  mutateSiteList,
  policyFromNativeMessage,
  refreshNativePolicy,
  renewMirrorLeaseIfExpired,
  syncNativePolicy,
  takeSyncError,
  type NativePolicy,
} from "./sync";
import {
  MAX_TEMPORARY_ALLOWS_PER_SESSION,
  TEMP_ALLOW_WAIT_BASE_SEC,
  TEMP_ALLOW_WAIT_CEILING_SEC,
  TEMP_ALLOW_WAIT_STEP_SEC,
  addTemporaryAllow,
  computeTemporaryAllowWaitSec,
  listTemporaryAllows,
  prepareTemporaryAllow,
  removeTemporaryAllow,
  validateTemporaryAllowDuration,
  type TemporaryAllowPrepareResult,
  type TemporaryAllowUnit,
} from "./temp_allow";

export {
  isValidStoredDomain,
  shouldTriggerStopChallenge,
  withLock,
  MAX_STORED_LIST_ENTRIES,
  addDomainRules,
  buildRules,
  buildLockdownRules,
  MAX_TEMPORARY_ALLOWS_PER_SESSION,
  TEMP_ALLOW_WAIT_BASE_SEC,
  TEMP_ALLOW_WAIT_STEP_SEC,
  TEMP_ALLOW_WAIT_CEILING_SEC,
  CHALLENGE_TYPES,
  TYPING_CHALLENGE_TEXT,
  DEFAULT_SETTINGS,
  scheduleRunsOn,
  getCurrentSchedule,
  scheduleOverlapsSession,
  getScheduleBoundary,
  computeScheduleSuppression,
  migrateStrayActiveSession,
  applyBlockingState,
  startSession,
  stopSession,
  mintChallenge,
  verifyChallenge,
  cancelChallenge,
  computeTemporaryAllowWaitSec,
  validateTemporaryAllowDuration,
  listTemporaryAllows,
  prepareTemporaryAllow,
  addTemporaryAllow,
  removeTemporaryAllow,
  createSchedule,
  updateSchedule,
  deleteSchedule,
  updateSettings,
  clearHistory,
  takeSyncError,
  flushPendingSyncActions,
  mutateSiteList,
  mirrorPlannedDuration,
  syncNativePolicy,
  checkNativePolicy,
  policyFromNativeMessage,
  connectNativePolicyPort,
  refreshNativePolicy,
  ensureSyncAlarm,
  type ActiveChallenge,
  type ActiveSessionRecord,
  type ArchivedOutcome,
  type ArchivedSessionRecord,
  type ChallengeProof,
  type DesktopMirrorActiveSessionRecord,
  type ManualActiveSessionRecord,
  type PendingSyncAction,
  type PendingTempAllowAttempt,
  type Schedule,
  type ScheduledActiveSessionRecord,
  type SessionChallengeSnapshot,
  type SettingsRecord,
  type StopPassRecord,
  type StopPassView,
  type StorageData,
  type TemporaryAllowPrepareResult,
  type TemporaryAllowRecord,
  type TemporaryAllowUnit,
};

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

registerReconcileHandlers({
  applyBlockingStateUnlocked,
  requestReconcile,
});

interface BackgroundResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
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

// ── Event listeners & worker lifecycle ────────────────────────────────────────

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

  const relevantKeys = [
    "active_session",
    "blocklist",
    "whitelist",
    "temporary_allowlist",
    "schedules",
  ];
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
