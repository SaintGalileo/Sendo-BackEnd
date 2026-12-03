/**
 * Pure coverage rules for pulses, weekly reports and priorities.
 *
 * Key rule: a missing record is "missing", never a zero submission. The 8:00 PM West African Time cutoff is a marker,
 * not a lock: today is "due" until 21:00 and "overdue" from 21:00 to midnight (still accepted, and labelled
 * late when submitted). A day with nothing submitted is "missing" only once it is over.
 */
import { EARLIEST_REPORT_DATE, PriorityStatus } from './eod.constants';
import {
  addCalendarDays,
  expectedReportingDaysBetween,
  lagosDateOf,
  mondayOf,
  pulseLateAfter,
  sundayOf,
  weeklyLateAfter,
} from './lagosTime';

export type PulseDayStatus = 'submitted' | 'missing' | 'due' | 'overdue' | 'upcoming';

export interface PulseDay {
  date: string;
  status: PulseDayStatus;
  /** True when the day was first submitted after the 21:00 marker. Only meaningful when submitted. */
  late: boolean;
}

export interface PulseCoverage {
  days: PulseDay[];
  /** Reporting days in range (Monday-Saturday). */
  expected: number;
  submitted: number;
  missing: number;
  due: number;
  /** Today, past the 21:00 marker, nothing submitted yet (still accepted, will be labelled late). */
  overdue: number;
  upcoming: number;
  /** Submitted days that were first submitted after the marker. */
  late: number;
  /** Submitted as a percentage of days that are over. Null when none are over. */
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
    return now.getTime() >= pulseLateAfter(date).getTime() ? 'overdue' : 'due';
  }
  return 'missing';
}

export function currentStreak(days: PulseDay[]): number {
  let streak = 0;
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const status = days[i].status;
    if (status === 'due' || status === 'overdue' || status === 'upcoming') continue;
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
  lateDates: ReadonlySet<string> = new Set(),
): PulseCoverage {
  const days: PulseDay[] = expectedReportingDaysBetween(from, to).map((date) => ({
    date,
    status: pulseDayStatus(date, submitted, now),
    late: submitted.has(date) && lateDates.has(date),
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
    overdue: count('overdue'),
    upcoming: count('upcoming'),
    late: days.filter((d) => d.late).length,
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
  if (now.getTime() >= weeklyLateAfter(weekStart).getTime()) return 'overdue';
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

/**
 * Everything from the launch day to today (West African Time). The reporting views default to this,
 * never to a fixed number of days. Before launch it collapses to today, which has no reporting days.
 */
export function sinceLaunchWindow(now: Date): { from: string; to: string } {
  const to = lagosDateOf(now);
  return { from: to < EARLIEST_REPORT_DATE ? to : EARLIEST_REPORT_DATE, to };
}

/** Inclusive "last N days" window ending today (West African Time). */
export function lastDaysWindow(now: Date, days: number): { from: string; to: string } {
  const to = lagosDateOf(now);
  return { from: addCalendarDays(to, -(days - 1)), to };
}
