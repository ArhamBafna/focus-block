export type SessionMode = "blocklist" | "lockdown";

export interface Schedule {
  id: string;
  start_time: string;
  end_time: string;
  mode: SessionMode;
  /** JavaScript weekday numbers: Sunday = 0 through Saturday = 6. */
  days_of_week: number[];
  /** Local calendar date (`YYYY-MM-DD`) of the final occurrence, or never. */
  ends_on: string | null;
}
