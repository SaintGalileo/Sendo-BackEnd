/**
 * Africa/Lagos calendar helpers.
 *
 * Lagos is WAT (UTC+1) all year and does not observe daylight saving, so a fixed offset is
 * exact. Dates are plain 'YYYY-MM-DD' strings in the Lagos calendar. Instants are JS Dates.
 * Pure functions, no I/O.
 */
import { EARLIEST_REPORT_DATE, LATE_AFTER_TIME, PULSE_DUE_TIME, WEEKLY_DUE_TIME } from './eod.constants';

const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date in 'YYYY-MM-DD' form (rejects 2026-02-30 and similar). */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/** The Africa/Lagos calendar date on which an instant falls. */
export function lagosDateOf(instant: Date): string {
  return new Date(instant.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

export function addCalendarDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** ISO weekday: Monday = 1 ... Saturday = 6, Sunday = 7. */
export function isoDayOfWeek(date: string): number {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return dow === 0 ? 7 : dow;
}

export function isMonday(date: string): boolean {
  return isoDayOfWeek(date) === 1;
}

/** Reporting days are Monday to Saturday. */
export function isReportingDay(date: string): boolean {
  const day = isoDayOfWeek(date);
  return day >= 1 && day <= 6;
}

/** Monday that starts the Monday-Saturday reporting week containing `date`. */
export function mondayOf(date: string): string {
  return addCalendarDays(date, 1 - isoDayOfWeek(date));
}

export function saturdayOf(weekStart: string): string {
  return addCalendarDays(weekStart, 5);
}

export function sundayOf(weekStart: string): string {
  return addCalendarDays(weekStart, 6);
}

/** Every Monday-Saturday date from `from` to `to` inclusive. Empty when from > to. */
export function reportingDaysBetween(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to; day = addCalendarDays(day, 1)) {
    if (isReportingDay(day)) days.push(day);
  }
  return days;
}

/** Every week-start Monday whose week overlaps [from, to]. */
export function weekStartsBetween(from: string, to: string): string[] {
  const weeks: string[] = [];
  for (let monday = mondayOf(from); monday <= to; monday = addCalendarDays(monday, 7)) {
    weeks.push(monday);
  }
  return weeks;
}

/** Reporting days in [from, to] on or after the launch floor. Days before launch are never expected. */
export function expectedReportingDaysBetween(from: string, to: string): string[] {
  return reportingDaysBetween(from < EARLIEST_REPORT_DATE ? EARLIEST_REPORT_DATE : from, to);
}

/** Week starts overlapping [from, to] whose report is due (on its Sunday) on or after the launch floor. */
export function expectedWeekStartsBetween(from: string, to: string): string[] {
  return weekStartsBetween(from, to).filter((weekStart) => sundayOf(weekStart) >= EARLIEST_REPORT_DATE);
}

/** The instant of a Lagos wall-clock time ('HH:mm') on a Lagos calendar date. */
export function lagosInstant(date: string, time: string): Date {
  return new Date(`${date}T${time}:00+01:00`);
}

/** When a daily pulse for `date` becomes due (8:00 PM Lagos on that day). */
export function pulseDueAt(date: string): Date {
  return lagosInstant(date, PULSE_DUE_TIME);
}

/** When the weekly report for `weekStart` becomes due (Sunday 8:00 PM Lagos). */
export function weeklyDueAt(weekStart: string): Date {
  return lagosInstant(sundayOf(weekStart), WEEKLY_DUE_TIME);
}

/** After this instant a first submission for the day is labelled late (21:00 Lagos on that day). */
export function pulseLateAfter(date: string): Date {
  return lagosInstant(date, LATE_AFTER_TIME);
}

/** After this instant a first submission of the weekly report is labelled late (Sunday 21:00 Lagos). */
export function weeklyLateAfter(weekStart: string): Date {
  return lagosInstant(sundayOf(weekStart), LATE_AFTER_TIME);
}

/** UTC bounds for an inclusive Lagos date range, for timestamptz filters. */
export function lagosRangeToUtc(from: string, to: string): { start: string; endExclusive: string } {
  return {
    start: lagosInstant(from, '00:00').toISOString(),
    endExclusive: lagosInstant(addCalendarDays(to, 1), '00:00').toISOString(),
  };
}

const DATE_LABEL = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

/** e.g. "Sat, 5 Dec 2026" for a Lagos calendar date. */
export function formatLagosDate(date: string): string {
  return DATE_LABEL.format(new Date(`${date}T12:00:00Z`));
}

const DATE_TIME_LABEL = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Africa/Lagos',
});

/** e.g. "05 Dec 2026, 20:00 WAT" for an instant, shown on the Lagos clock. */
export function formatLagosDateTime(instant: Date): string {
  return `${DATE_TIME_LABEL.format(instant)} WAT`;
}
