/**
 * Date helpers for tests. Africa/Lagos is UTC+1 all year (no DST), so a fixed offset is exact.
 * These mirror the production helpers in src/modules/eod/lagosTime.ts; a separate test
 * checks that both agree on the boundaries.
 */

/**
 * The pinned "today" for database tests (a Wednesday). The database clock is overridden to this
 * date in helpers/db.ts so windows are deterministic. It is chosen so that every window the tests
 * reach (14 days back for pulses, 2 weeks back for weekly reports) stays on or after the launch
 * floor of 2 December 2026. The real clock must not decide which rows are valid.
 */
export const TEST_TODAY = '2026-12-23';

export function lagosToday(): string {
  return TEST_TODAY;
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** ISO day of week: Monday = 1 ... Sunday = 7. */
export function isoDow(date: string): number {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 ? 7 : dow;
}

export function mondayOf(date: string): string {
  return addDays(date, -(isoDow(date) - 1));
}

/** Monday-Saturday dates inside the 14-day EOD window (today back to today - 14), newest first. */
export function reportingDaysInWindow(today: string = lagosToday()): string[] {
  const days: string[] = [];
  for (let back = 0; back <= 14; back += 1) {
    const day = addDays(today, -back);
    if (isoDow(day) <= 6) days.push(day);
  }
  return days;
}

/** The most recent Sunday inside the window, or null if there is none (never happens in practice). */
export function sundayInWindow(today: string = lagosToday()): string | null {
  for (let back = 0; back <= 14; back += 1) {
    const day = addDays(today, -back);
    if (isoDow(day) === 7) return day;
  }
  return null;
}
