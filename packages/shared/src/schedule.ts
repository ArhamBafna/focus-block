import type { Schedule } from "./types";

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export type ScheduleLike = Pick<Schedule, "id" | "start_time" | "end_time"> & {
  days_of_week?: number[];
  ends_on?: string | null;
};

export function parseTime(value: string): number | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

export function isDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

export function localDateKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function normalizeDays(days: number[]): number[] {
  return [...new Set(days.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort(
    (a, b) => a - b
  );
}

export function scheduleDays(schedule: Pick<ScheduleLike, "days_of_week">): number[] {
  const days = Array.isArray(schedule.days_of_week) ? normalizeDays(schedule.days_of_week) : [];
  // Legacy schedules had no weekday choice and always repeated daily.
  return days.length > 0 ? days : ALL_DAYS;
}

export function dateRangesOverlap(
  firstEndsOn: string | null | undefined,
  secondEndsOn: string | null
): boolean {
  const today = localDateKey();
  const first = firstEndsOn ?? null;
  return (first === null || first >= today) && (secondEndsOn === null || secondEndsOn >= today);
}

export function validateSchedule(
  startTime: string,
  endTime: string,
  daysOfWeek: number[],
  endsOn: string | null,
  existingSchedules: ReadonlyArray<ScheduleLike>,
  excludedId?: string
): { days: number[]; endsOn: string | null } {
  const start = parseTime(startTime);
  const end = parseTime(endTime);
  if (start === null || end === null) throw new Error("Enter valid start and end times.");
  if (start >= end) throw new Error("End time must be after start time.");

  const days = normalizeDays(daysOfWeek);
  if (days.length === 0) throw new Error("Choose at least one day.");

  if (endsOn !== null) {
    if (!isDateKey(endsOn)) throw new Error("Choose a valid end date.");
    if (endsOn < localDateKey()) throw new Error("End date cannot be in the past.");
  }

  const overlap = existingSchedules.find((schedule) => {
    if (schedule.id === excludedId) return false;
    const existingStart = parseTime(schedule.start_time);
    const existingEnd = parseTime(schedule.end_time);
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
    throw new Error(
      `Schedule overlaps with ${overlap.start_time}–${overlap.end_time} on one or more selected days.`
    );
  }

  return { days, endsOn };
}
