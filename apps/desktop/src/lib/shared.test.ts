import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALL_DAYS,
  dateRangesOverlap,
  isDateKey,
  isValidStoredDomain,
  localDateKey,
  normalizeDays,
  normalizeDomain,
  parseTime,
  SAFE_DOMAIN_CHARS,
  validateSchedule,
  type Schedule,
} from "@shared";

afterEach(() => {
  vi.useRealTimers();
});

describe("@shared date & schedule helpers", () => {
  it("parseTime accepts valid HH:MM and rejects invalid strings", () => {
    expect(parseTime("00:00")).toBe(0);
    expect(parseTime("09:05")).toBe(9 * 60 + 5);
    expect(parseTime("23:59")).toBe(23 * 60 + 59);
    expect(parseTime("9:05")).toBeNull();
    expect(parseTime("24:00")).toBeNull();
    expect(parseTime("12:60")).toBeNull();
    expect(parseTime("abc")).toBeNull();
  });

  it("isDateKey validates real YYYY-MM-DD calendar dates", () => {
    expect(isDateKey("2026-08-24")).toBe(true);
    expect(isDateKey("2024-02-29")).toBe(true);
    expect(isDateKey("2026-02-29")).toBe(false);
    expect(isDateKey("2026-04-31")).toBe(false);
    expect(isDateKey("2026-8-24")).toBe(false);
    expect(isDateKey("not-a-date")).toBe(false);
  });

  it("localDateKey formats YYYY-MM-DD in local time", () => {
    expect(localDateKey(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(localDateKey(new Date(2026, 11, 31, 0, 1))).toBe("2026-12-31");
  });

  it("normalizeDays filters invalid values, deduplicates, and sorts", () => {
    expect(normalizeDays([5, 1, 5, -1, 7, 1.5, 0])).toEqual([0, 1, 5]);
    expect(normalizeDays([])).toEqual([]);
  });

  it("dateRangesOverlap treats past end dates as non-overlapping", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 24, 10, 0));

    expect(dateRangesOverlap(null, null)).toBe(true);
    expect(dateRangesOverlap("2026-08-24", null)).toBe(true);
    expect(dateRangesOverlap("2026-08-23", null)).toBe(false);
    expect(dateRangesOverlap(null, "2026-08-23")).toBe(false);
    expect(dateRangesOverlap("2026-08-25", "2026-08-24")).toBe(true);
  });

  it("validateSchedule checks times, days, end date, and overlaps", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 24, 10, 0));

    const existing: Schedule[] = [
      {
        id: "s1",
        start_time: "09:00",
        end_time: "12:00",
        mode: "blocklist",
        days_of_week: [1, 3],
        ends_on: null,
      },
      {
        id: "expired",
        start_time: "09:00",
        end_time: "12:00",
        mode: "blocklist",
        days_of_week: [2],
        ends_on: "2026-08-23",
      },
    ];

    expect(validateSchedule("12:00", "13:00", [3, 1, 3], "2026-08-24", existing)).toEqual({
      days: [1, 3],
      endsOn: "2026-08-24",
    });
    // Day 2 only had an expired schedule, so a new schedule on day 2 succeeds.
    expect(validateSchedule("10:00", "11:00", [2], null, existing)).toEqual({
      days: [2],
      endsOn: null,
    });
    // Excluded id skips self-overlap.
    expect(validateSchedule("09:30", "11:30", [1], null, existing, "s1")).toEqual({
      days: [1],
      endsOn: null,
    });

    expect(() => validateSchedule("12:00", "12:00", ALL_DAYS, null, existing)).toThrow(
      /after start time/
    );
    expect(() => validateSchedule("10:00", "11:00", [], null, existing)).toThrow(/at least one day/);
    expect(() => validateSchedule("10:00", "11:00", [4], "2026-08-23", existing)).toThrow(/past/);
    expect(() => validateSchedule("11:00", "13:00", [3], null, existing)).toThrow(/overlaps/);
  });
});

describe("@shared domain helpers", () => {
  it("exports SAFE_DOMAIN_CHARS and enforces safe characters and 4-char wildcard floor", () => {
    expect(SAFE_DOMAIN_CHARS.test("example.com")).toBe(true);
    expect(SAFE_DOMAIN_CHARS.test("bad(.com")).toBe(false);

    expect(isValidStoredDomain("example.com")).toBe(true);
    expect(isValidStoredDomain("*game")).toBe(true);
    expect(isValidStoredDomain("*abc")).toBe(false);
    expect(isValidStoredDomain("bad(.com")).toBe(false);
    expect(normalizeDomain("https://WWW.Example.com:8080/path?q=1#h")).toBe("example.com");
    expect(normalizeDomain("  *Game ")).toBe("*game");
    expect(normalizeDomain("*abc")).toBeNull();
  });
});
