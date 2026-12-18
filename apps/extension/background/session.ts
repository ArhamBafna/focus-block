import { parseTime } from "@shared";
import {
  shouldTriggerStopChallenge,
  type ActiveSessionRecord,
  type ArchivedOutcome,
  type ArchivedSessionRecord,
  type Schedule,
  type SettingsRecord,
  type TemporaryAllowRecord,
} from "../shared/storage-types";
import {
  buildLockdownRules,
  buildRules,
  buildRulesForSession,
  clearAllRules,
  installAndVerifyRules,
  updateBlockingRules,
} from "./rules";
import {
  computeScheduleSuppression,
  getCurrentSchedule,
  getScheduleBoundary,
  scheduleNextBoundaryAlarm,
} from "./schedules";
import {
  ALARM_SESSION_EXPIRY,
  NATIVE_MIRROR_MAX_UNVERIFIED_SEC,
  VALID_STOP_CHALLENGES,
  challengeSnapshot,
  clearMirror,
  clearSessionScopedEphemera,
  finalizeActiveSession,
  getEffectiveChallengeSettings,
  getSettingsUnlocked,
  pushHistory,
  setIfChanged,
  storageGet,
  storageGetRaw,
  storageSet,
  withLock,
} from "./storage";
import { getActiveTemporaryAllows, scheduleTemporaryAllowExpiry } from "./temp_allow";

/**
 * A terminal-status record sitting in the active slot is a stray from a
 * partial write. On the next apply it is archived into history with its own
 * recorded end time (or now) and blocking rules are cleared.
 */
function isActiveSessionShape(value: unknown): value is ActiveSessionRecord {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const hasBase =
    typeof v.id === "string" &&
    v.status === "active" &&
    (v.mode === "blocklist" || v.mode === "lockdown") &&
    typeof v.started_at === "string" &&
    typeof v.planned_duration_sec === "number" &&
    Array.isArray(v.blocklist_snapshot) &&
    Array.isArray(v.whitelist_snapshot);
  if (!hasBase) return false;
  if (v.kind === "manual") return true;
  if (v.kind === "scheduled") {
    return typeof v.scheduled_schedule_id === "string" && v.scheduled_schedule_id.length > 0;
  }
  if (v.kind === "desktop_mirror") {
    return v.ends_at === null || typeof v.ends_at === "string";
  }
  return false;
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
    kind:
      stray.kind === "scheduled" || typeof stray.scheduled_schedule_id === "string"
        ? "scheduled"
        : "manual",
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
  now: Date,
  temporaryAllows: TemporaryAllowRecord[]
): Promise<ActiveSessionRecord> {
  const blocklist = ((await storageGet("blocklist")) ?? []).map((entry) => entry.domain);
  const whitelist = ((await storageGet("whitelist")) ?? []).map((entry) => entry.domain);
  const settings = await getSettingsUnlocked();
  const end = getScheduleBoundary(schedule, "end_time", now);
  const remaining = end ? Math.max(1, Math.ceil((end.getTime() - now.getTime()) / 1000)) : 1;
  const session: ActiveSessionRecord = {
    kind: "scheduled",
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

  const rules = buildRulesForSession(
    session.mode,
    blocklist,
    whitelist,
    temporaryAllows.map((entry) => entry.domain)
  );
  try {
    await installAndVerifyRules(rules);
  } catch (error) {
    if (!existing) {
      await clearAllRules().catch(() => undefined);
    }
    throw error;
  }

  if (existing) {
    // Superseded by the new scheduled session.
    await finalizeActiveSession("stopped");
  }
  await storageSet("active_session", session);
  return session;
}

/**
 * The expiry transition itself. Callers must already hold the mutation lock;
 * every exported mutator takes it, and internal callers are inside it.
 */
export async function expireSessionUnlocked(): Promise<void> {
  const session = await storageGet("active_session");
  if (!session) return;

  // A manual session started after this expiry was scheduled must survive.
  // Stale alarms racing a fresh start are no-ops; real expiry still fires.
  if (session.kind === "scheduled") {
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
  if (session.kind === "desktop_mirror") {
    await clearMirror();
    await clearAllRules();
    await chrome.alarms.clear(ALARM_SESSION_EXPIRY);
    return;
  }

  // A scheduled session whose schedule was deleted mid-session is cancelled,
  // not completed (issue #25).
  const outcome = await scheduledSessionOutcome(
    session.kind === "scheduled" ? session.scheduled_schedule_id : null
  );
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
export async function applyBlockingStateUnlocked(): Promise<void> {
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
  const mirrored = session?.kind === "desktop_mirror";
  if (currentSchedule && !mirrored) {
    if (
      !session ||
      session.kind !== "scheduled" ||
      session.scheduled_schedule_id !== currentSchedule.id
    ) {
      session = await activateScheduledSession(
        session,
        currentSchedule,
        new Date(),
        temporaryAllows
      );
    } else {
      const end = getScheduleBoundary(currentSchedule, "end_time", new Date());
      if (end && end.getTime() <= Date.now()) {
        await expireSessionUnlocked();
        return;
      }
      // planned_duration_sec stays frozen at the activation value; the expiry
      // alarm below is recomputed from live time without rewriting storage.
    }
  } else if (session?.kind === "scheduled") {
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
  const leaseSpent = session.kind !== "scheduled" && elapsed >= session.planned_duration_sec;
  if (leaseSpent) {
    if (session.kind !== "desktop_mirror") {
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
  if (session.kind === "scheduled" && currentSchedule?.id === session.scheduled_schedule_id) {
    const end = getScheduleBoundary(currentSchedule, "end_time", new Date());
    remainingSec = end ? Math.max(1, Math.ceil((end.getTime() - Date.now()) / 1000)) : 1;
    chrome.alarms.create(ALARM_SESSION_EXPIRY, {
      when: Date.now() + remainingSec * 1000,
    });
  } else {
    const isMirror = session.kind === "desktop_mirror";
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
      kind: "manual",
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
    const rules = buildRulesForSession(mode, blocklist, whitelist, allowDomains);

    try {
      await installAndVerifyRules(rules);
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
      if (active.kind === "desktop_mirror") {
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

      if (active.kind === "scheduled") {
        const schedules = (await storageGet("schedules")) ?? [];
        const schedule = schedules.find((item) => item.id === active.scheduled_schedule_id);
        const endMinutes = schedule ? parseTime(schedule.end_time) : null;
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

// ── Settings & History (worker-owned) ────────────────────────────────────────

export async function updateSettings(input: Partial<SettingsRecord>): Promise<SettingsRecord> {
  return withLock(async () => {
    if (!input || typeof input !== "object") {
      throw new Error("Invalid settings payload.");
    }
    const current = await getSettingsUnlocked();
    const stopChallenge =
      typeof input.stop_challenge === "string" ? input.stop_challenge : current.stop_challenge;
    if (
      !VALID_STOP_CHALLENGES.includes(stopChallenge as (typeof VALID_STOP_CHALLENGES)[number])
    ) {
      throw new Error("Unsupported stop challenge type.");
    }
    const countdownDuration =
      input.challenge_countdown_duration !== undefined
        ? input.challenge_countdown_duration
        : current.challenge_countdown_duration;
    if (
      !Number.isInteger(countdownDuration) ||
      countdownDuration < 1 ||
      countdownDuration > 3600
    ) {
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
