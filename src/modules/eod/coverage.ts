/**
 * Pure coverage rules for pulses, weekly reports and priorities.
 *
 * Key rule: a missing record is "missing", never a zero submission. A day becomes missing only
 * after its 8:00 PM Lagos cutoff, so a day still in progress is "due", not "missing".
 */
import { PriorityStatus } from './eod.constants';
import {
  addCalendarDays,
  lagosDateOf,
  mondayOf,
  pulseDueAt,
  reportingDaysBetween,
  sundayOf,
  weeklyDueAt,
} from './lagosTime';

export type PulseDayStatus = 'submitted' | 'missing' | 'due' | 'upcoming';

export interface PulseDay {
  date: string;
  status: PulseDayStatus;
}

export interface PulseCoverage {
  days: PulseDay[];
  /** Reporting days in range (Monday-Saturday). */
  expected: number;
  submitted: number;
  missing: number;
  due: number;
  upcoming: number;
  /** Submitted as a percentage of days whose cutoff has passed. Null when none have passed. */
  percentage: number | null;
  /** Consecutive submitted days ending at the most recent closed day. */
  streak: number;
  missingDates: string[];
}

export function pulseDayStatus(date: string, submitted: ReadonlySet<string>, now: Date): PulseDayStatus {
  if (submitted.has(date)) return 'submitted';
  const today = lagosDateOf(now);
  if (date > today) return 'upcoming';
  if (date === today) {
    return now.getTime() >= pulseDueAt(date).getTime() ? 'missing' : 'due';
  }
  return 'missing';
}

export function currentStreak(days: PulseDay[]): number {
  let streak = 0;
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const status = days[i].status;
    if (status === 'due' || status === 'upcoming') continue;
    if (status === 'submitted') {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

export function computeCoverage(
  from: string,
  to: string,
  submitted: ReadonlySet<string>,
  now: Date,
): PulseCoverage {
  const days = reportingDaysBetween(from, to).map((date) => ({
    date,
    status: pulseDayStatus(date, submitted, now),
  }));
  const count = (status: PulseDayStatus) => days.filter((d) => d.status === status).length;
  const submittedCount = count('submitted');
  const missing = count('missing');
  const closed = submittedCount + missing;
  return {
    days,
    expected: days.length,
    submitted: submittedCount,
    missing,
    due: count('due'),
    upcoming: count('upcoming'),
    percentage: closed === 0 ? null : Math.round((submittedCount / closed) * 100),
    streak: currentStreak(days),
    missingDates: days.filter((d) => d.status === 'missing').map((d) => d.date),
  };
}

export type WeeklyDisplayStatus = 'submitted' | 'draft' | 'due' | 'overdue' | 'upcoming';

/**
 * Status of a Monday-start week's report.
 * `report` is null when no row exists, 'draft' or 'submitted' otherwise.
 */
export function weeklyDisplayStatus(
  weekStart: string,
  report: 'draft' | 'submitted' | null,
  now: Date,
): WeeklyDisplayStatus {
  if (report === 'submitted') return 'submitted';
  const currentWeek = mondayOf(lagosDateOf(now));
  if (weekStart > currentWeek) return 'upcoming';
  if (now.getTime() >= weeklyDueAt(weekStart).getTime()) return 'overdue';
  return report === 'draft' ? 'draft' : 'due';
}

export type PriorityTiming = 'done' | 'overdue' | 'due_soon' | 'upcoming';

const DUE_SOON_MS = 48 * 60 * 60 * 1000;

export function priorityTiming(deadline: Date, status: PriorityStatus, now: Date): PriorityTiming {
  if (status === 'done') return 'done';
  if (deadline.getTime() < now.getTime()) return 'overdue';
  if (deadline.getTime() - now.getTime() <= DUE_SOON_MS) return 'due_soon';
  return 'upcoming';
}

/** Monday start of the reporting week that is current in Lagos. */
export function currentWeekStart(now: Date): string {
  return mondayOf(lagosDateOf(now));
}

/** Sunday that closes the current reporting week (review day). */
export function currentWeekSunday(now: Date): string {
  return sundayOf(currentWeekStart(now));
}

/** Inclusive "last N days" window ending today (Lagos). */
export function lastDaysWindow(now: Date, days: number): { from: string; to: string } {
  const to = lagosDateOf(now);
  return { from: addCalendarDays(to, -(days - 1)), to };
}
