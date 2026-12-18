import { ALL_DAYS, localDateKey, parseTime, scheduleDays, validateSchedule } from "@shared";
import { type ActiveSessionRecord, type Schedule } from "../shared/storage-types";
import {
  ALARM_SCHEDULE_BOUNDARY,
  runApplyBlockingStateUnlocked,
  storageGet,
  storageSet,
  withLock,
} from "./storage";

export function scheduleRunsOn(schedule: Schedule, day: Date): boolean {
  const endsOn = typeof schedule.ends_on === "string" ? schedule.ends_on : null;
  return (
    scheduleDays(schedule).includes(day.getDay()) &&
    (endsOn === null || localDateKey(day) <= endsOn)
  );
}

export function getCurrentSchedule(schedules: Schedule[], now = new Date()): Schedule | null {
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  return (
    schedules.find((schedule) => {
      const start = parseTime(schedule.start_time);
      const end = parseTime(schedule.end_time);
      return (
        scheduleRunsOn(schedule, now) &&
        start !== null &&
        end !== null &&
        start < end &&
        currentMinutes >= start &&
        currentMinutes < end
      );
    }) ?? null
  );
}

export function scheduleOverlapsSession(
  schedule: Schedule,
  active: ActiveSessionRecord,
  now = new Date()
): boolean {
  if (getCurrentSchedule([schedule], now) !== null) return true;
  const sessionEndMs =
    active.kind === "desktop_mirror" && typeof active.ends_at === "number"
      ? active.ends_at
      : active.planned_duration_sec > 0
        ? Date.parse(active.started_at) + active.planned_duration_sec * 1000
        : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(sessionEndMs) && active.planned_duration_sec === 0) {
    // Indefinite session: any upcoming schedule window would supersede it.
    return true;
  }
  const nowMs = now.getTime();
  for (let offset = 0; offset < 8; offset += 1) {
    const day = new Date(now);
    day.setDate(day.getDate() + offset);
    if (!scheduleRunsOn(schedule, day)) continue;
    const start = getScheduleBoundary(schedule, "start_time", day);
    const end = getScheduleBoundary(schedule, "end_time", day);
    if (!start || !end) continue;
    if (end.getTime() > nowMs && start.getTime() < sessionEndMs) {
      return true;
    }
  }
  return false;
}

export function getScheduleBoundary(
  schedule: Schedule,
  key: "start_time" | "end_time",
  day: Date
): Date | null {
  const minutes = parseTime(schedule[key]);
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

export async function scheduleNextBoundaryAlarm(schedules: Schedule[]): Promise<void> {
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

export async function createSchedule(params: {
  start_time: string;
  end_time: string;
  mode: "blocklist" | "lockdown";
  days_of_week?: number[];
  ends_on?: string | null;
}): Promise<Schedule> {
  return withLock(async () => {
    const schedules = (await storageGet("schedules")) ?? [];
    const { days, endsOn } = validateSchedule(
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
    if (active && active.status === "active" && scheduleOverlapsSession(schedule, active)) {
      throw new Error(
        "Cannot create a schedule that overlaps an active window while a focus session is running. Stop the session first."
      );
    }

    await storageSet("schedules", [...schedules, schedule]);
    await runApplyBlockingStateUnlocked();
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
    if (
      active &&
      active.status === "active" &&
      active.kind === "scheduled" &&
      active.scheduled_schedule_id === params.id
    ) {
      throw new Error(
        "Cannot edit this schedule while its session is active. Stop the session first."
      );
    }

    const { days, endsOn } = validateSchedule(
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

    if (active && active.status === "active" && scheduleOverlapsSession(updated, active)) {
      throw new Error(
        "Cannot move a schedule into an active focus session window. Stop the session first."
      );
    }

    await storageSet(
      "schedules",
      schedules.map((schedule) => (schedule.id === params.id ? updated : schedule))
    );
    await runApplyBlockingStateUnlocked();
    return updated;
  });
}

export async function deleteSchedule(id: string): Promise<null> {
  return withLock(async () => {
    const active = await storageGet("active_session");
    if (
      active &&
      active.status === "active" &&
      active.kind === "scheduled" &&
      active.scheduled_schedule_id === id
    ) {
      throw new Error(
        "Cannot delete this schedule while its session is active. Stop the session first."
      );
    }

    const schedules = (await storageGet("schedules")) ?? [];
    await storageSet(
      "schedules",
      schedules.filter((schedule) => schedule.id !== id)
    );
    await runApplyBlockingStateUnlocked();
    return null;
  });
}
