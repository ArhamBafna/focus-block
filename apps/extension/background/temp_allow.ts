import { normalizeDomain } from "@shared";
import {
  type ActiveSessionRecord,
  type PendingTempAllowAttempt,
  type TemporaryAllowRecord,
} from "../shared/storage-types";
import {
  ALARM_TEMP_ALLOW_EXPIRY,
  generateToken,
  runApplyBlockingStateUnlocked,
  setIfChanged,
  storageGet,
  storageSet,
  withLock,
} from "./storage";

export const MAX_TEMPORARY_ALLOWS_PER_SESSION = 5;
export const TEMP_ALLOW_WAIT_BASE_SEC = 30;
export const TEMP_ALLOW_WAIT_STEP_SEC = 30;
export const TEMP_ALLOW_WAIT_CEILING_SEC = 150;
const TEMP_ALLOW_ATTEMPT_TTL_MS = 10 * 60 * 1000;

export type TemporaryAllowUnit = "seconds" | "minutes" | "hours";

export interface TemporaryAllowPrepareResult {
  attempt_id: string;
  wait_sec: number;
  ready_at: number;
  used_count: number;
  max_count: number;
  remaining_count: number;
}

export async function getActiveTemporaryAllows(): Promise<TemporaryAllowRecord[]> {
  const entries = await storageGet("temporary_allowlist");
  const now = Date.now();
  const active = (Array.isArray(entries) ? entries : []).filter(
    (entry) =>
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

export async function scheduleTemporaryAllowExpiry(
  entries: { expires_at: number }[]
): Promise<void> {
  await chrome.alarms.clear(ALARM_TEMP_ALLOW_EXPIRY);
  const nextExpiry = entries.reduce<number | null>(
    (next, entry) => (next === null || entry.expires_at < next ? entry.expires_at : next),
    null
  );
  if (nextExpiry !== null) {
    await chrome.alarms.create(ALARM_TEMP_ALLOW_EXPIRY, { when: nextExpiry });
  }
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
      await runApplyBlockingStateUnlocked();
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
    if (active.kind === "desktop_mirror") {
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
    if (active.kind === "desktop_mirror") {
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

    const norm = typeof params.domain === "string" ? normalizeDomain(params.domain) : null;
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
    await runApplyBlockingStateUnlocked();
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
    await runApplyBlockingStateUnlocked();
    return null;
  });
}
