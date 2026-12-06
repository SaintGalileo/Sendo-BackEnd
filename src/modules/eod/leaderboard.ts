/**
 * Leaderboard scores. Pure: the route loads facts, this file turns them into chart points.
 *
 * Each point is that bucket scored against the best person in the same role for that same bucket.
 * Days reported and on-time use the same weights for both roles. Output weights differ.
 * Orders and "every assigned target done" sit on top of 100.
 */
import { EARLIEST_REPORT_DATE } from './eod.constants';
import {
  addCalendarDays,
  expectedReportingDaysBetween,
  expectedWeekStartsBetween,
  mondayOf,
  saturdayOf,
} from './lagosTime';

export const LEADERBOARD_PERIODS = ['week', 'month', 'quarter', 'year', 'all'] as const;
export type LeaderboardPeriod = (typeof LEADERBOARD_PERIODS)[number];

export interface LeaderboardFacts {
  people: Array<{
    userId: string;
    displayName: string;
    pulseRole: 'city_admin' | 'engineer';
    city: string | null;
  }>;
  pulses: Array<{
    userId: string;
    date: string;
    late: boolean;
    merchantsSignedUp: number;
    couriersRecruited: number;
  }>;
  weeks: Array<{
    userId: string;
    weekStart: string;
    socialPosts: number;
    tasksDone: number;
    targetsTotal: number;
    targetsDone: number;
  }>;
  orders: Array<{ city: string; date: string; count: number }>;
}

export interface LeaderboardPoint {
  bucket: string;
  label: string;
  score: number;
  daysSubmitted: number;
  daysExpected: number;
  onTime: number;
  merchantsSignedUp: number;
  couriersRecruited: number;
  socialPosts: number;
  ordersCompleted: number;
  tasksDone: number;
  targetsBonus: number;
  ordersBonus: number;
}

export interface LeaderboardSeries {
  userId: string;
  displayName: string;
  pulseRole: 'city_admin' | 'engineer';
  city: string | null;
  points: LeaderboardPoint[];
}

interface Bucket {
  from: string;
  to: string;
  label: string;
  /** Day buckets attach weekly extras only on Saturday. Week-or-wider buckets include them whenever the week overlaps. */
  day: boolean;
}

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function addMonths(monthFirst: string, count: number): string {
  const [y, m] = monthFirst.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + count, 1));
  return d.toISOString().slice(0, 10);
}

function quarterStart(date: string): string {
  const month = Number(date.slice(5, 7));
  const q = Math.floor((month - 1) / 3) * 3 + 1;
  return `${date.slice(0, 4)}-${String(q).padStart(2, '0')}-01`;
}

function clampFrom(date: string): string {
  return date < EARLIEST_REPORT_DATE ? EARLIEST_REPORT_DATE : date;
}

export function periodBounds(period: LeaderboardPeriod, today: string): { from: string; to: string } {
  const to = today;
  if (period === 'week') return { from: mondayOf(today), to: saturdayOf(mondayOf(today)) < today ? saturdayOf(mondayOf(today)) : today };
  if (period === 'month') return { from: clampFrom(monthStart(today)), to };
  if (period === 'quarter') return { from: clampFrom(quarterStart(today)), to };
  if (period === 'year') return { from: clampFrom(`${today.slice(0, 4)}-01-01`), to };
  return { from: EARLIEST_REPORT_DATE, to };
}

function dayLabel(date: string): string {
  return DAY_NAMES[new Date(`${date}T00:00:00Z`).getUTCDay() === 0 ? 6 : new Date(`${date}T00:00:00Z`).getUTCDay() - 1];
}

function monthLabel(monthFirst: string): string {
  const d = new Date(`${monthFirst}T00:00:00Z`);
  return d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' });
}

export function bucketsFor(period: LeaderboardPeriod, today: string): Bucket[] {
  const bounds = periodBounds(period, today);
  if (period === 'week') {
    const days = expectedReportingDaysBetween(mondayOf(today), saturdayOf(mondayOf(today))).filter((d) => d <= today);
    return days.map((date) => ({ from: date, to: date, label: dayLabel(date), day: true }));
  }
  if (period === 'month' || period === 'quarter') {
    return expectedWeekStartsBetween(bounds.from, bounds.to)
      .filter((weekStart) => weekStart <= today)
      .map((weekStart) => {
        const end = saturdayOf(weekStart) < bounds.to ? saturdayOf(weekStart) : bounds.to;
        const start = weekStart < bounds.from ? bounds.from : weekStart;
        return { from: start, to: end > today ? today : end, label: `Week of ${weekStart.slice(8)} ${monthLabel(monthStart(weekStart))}`, day: false };
      });
  }
  const months: Bucket[] = [];
  for (let cursor = monthStart(bounds.from); cursor <= bounds.to; cursor = addMonths(cursor, 1)) {
    const start = cursor < bounds.from ? bounds.from : cursor;
    const next = addMonths(cursor, 1);
    const end = addCalendarDays(next, -1);
    const to = end < bounds.to ? end : bounds.to;
    if (start <= to) months.push({ from: start, to, label: monthLabel(cursor), day: false });
  }
  return months;
}

function share(value: number, best: number): number {
  if (best <= 0) return 0;
  return value / best;
}

interface Raw {
  userId: string;
  daysSubmitted: number;
  daysExpected: number;
  onTime: number;
  merchantsSignedUp: number;
  couriersRecruited: number;
  socialPosts: number;
  ordersCompleted: number;
  tasksDone: number;
  targetsBonus: number;
}

function weekInBucket(weekStart: string, bucket: Bucket): boolean {
  if (bucket.day) return bucket.from === saturdayOf(weekStart);
  return weekStart <= bucket.to && saturdayOf(weekStart) >= bucket.from;
}

function rawFor(person: LeaderboardFacts['people'][number], bucket: Bucket, facts: LeaderboardFacts, today: string): Raw {
  const to = bucket.to > today ? today : bucket.to;
  const expected = expectedReportingDaysBetween(bucket.from, to);
  const pulses = facts.pulses.filter((p) => p.userId === person.userId && p.date >= bucket.from && p.date <= to);
  const weeks = facts.weeks.filter((w) => w.userId === person.userId && weekInBucket(w.weekStart, bucket));
  let orders = 0;
  if (person.pulseRole === 'city_admin' && person.city) {
    const orderFrom = bucket.day ? (bucket.from === saturdayOf(mondayOf(bucket.from)) ? mondayOf(bucket.from) : null) : bucket.from;
    const orderTo = bucket.day ? bucket.from : to;
    if (orderFrom) {
      orders = facts.orders
        .filter((o) => o.city === person.city && o.date >= orderFrom && o.date <= orderTo)
        .reduce((sum, o) => sum + o.count, 0);
    }
  }
  const targetsTotal = weeks.reduce((sum, w) => sum + w.targetsTotal, 0);
  const targetsDone = weeks.reduce((sum, w) => sum + w.targetsDone, 0);
  return {
    userId: person.userId,
    daysSubmitted: pulses.length,
    daysExpected: expected.length,
    onTime: pulses.filter((p) => !p.late).length,
    merchantsSignedUp: pulses.reduce((sum, p) => sum + p.merchantsSignedUp, 0),
    couriersRecruited: pulses.reduce((sum, p) => sum + p.couriersRecruited, 0),
    socialPosts: weeks.reduce((sum, w) => sum + w.socialPosts, 0),
    ordersCompleted: orders,
    tasksDone: weeks.reduce((sum, w) => sum + w.tasksDone, 0),
    targetsBonus: targetsTotal > 0 && targetsDone === targetsTotal ? 10 : 0,
  };
}

function daysRatio(row: Raw): number {
  return row.daysExpected > 0 ? row.daysSubmitted / row.daysExpected : 0;
}

function onTimeRatio(row: Raw): number {
  return row.daysSubmitted > 0 ? row.onTime / row.daysSubmitted : 0;
}

function scoreCity(row: Raw, rows: Raw[]): { score: number; ordersBonus: number } {
  const ordersBonus = 15 * share(row.ordersCompleted, Math.max(...rows.map((r) => r.ordersCompleted)));
  const score =
    20 * share(daysRatio(row), Math.max(...rows.map(daysRatio))) +
    15 * share(onTimeRatio(row), Math.max(...rows.map(onTimeRatio))) +
    25 * share(row.merchantsSignedUp, Math.max(...rows.map((r) => r.merchantsSignedUp))) +
    20 * share(row.couriersRecruited, Math.max(...rows.map((r) => r.couriersRecruited))) +
    20 * share(row.socialPosts, Math.max(...rows.map((r) => r.socialPosts))) +
    ordersBonus +
    row.targetsBonus;
  return { score, ordersBonus };
}

function scoreEngineer(row: Raw, rows: Raw[]): { score: number; ordersBonus: number } {
  const score =
    20 * share(daysRatio(row), Math.max(...rows.map(daysRatio))) +
    15 * share(onTimeRatio(row), Math.max(...rows.map(onTimeRatio))) +
    65 * share(row.tasksDone, Math.max(...rows.map((r) => r.tasksDone))) +
    row.targetsBonus;
  return { score, ordersBonus: 0 };
}

function roundScore(value: number): number {
  return Math.round(value * 10) / 10;
}

export function buildLeaderboard(facts: LeaderboardFacts, period: LeaderboardPeriod, today: string): LeaderboardSeries[] {
  const buckets = bucketsFor(period, today);
  const active = facts.people.filter((p) => p.pulseRole === 'city_admin' || p.pulseRole === 'engineer');
  return active.map((person) => {
    const peers = active.filter((p) => p.pulseRole === person.pulseRole);
    const points = buckets.map((bucket) => {
      const rows = peers.map((peer) => rawFor(peer, bucket, facts, today));
      const mine = rows.find((r) => r.userId === person.userId)!;
      const scored = person.pulseRole === 'city_admin' ? scoreCity(mine, rows) : scoreEngineer(mine, rows);
      const ordersBonus = roundScore(scored.ordersBonus);
      const score = scored.score;
      return {
        bucket: bucket.from,
        label: bucket.label,
        score: roundScore(score),
        daysSubmitted: mine.daysSubmitted,
        daysExpected: mine.daysExpected,
        onTime: mine.onTime,
        merchantsSignedUp: mine.merchantsSignedUp,
        couriersRecruited: mine.couriersRecruited,
        socialPosts: mine.socialPosts,
        ordersCompleted: mine.ordersCompleted,
        tasksDone: mine.tasksDone,
        targetsBonus: mine.targetsBonus,
        ordersBonus,
      };
    });
    return {
      userId: person.userId,
      displayName: person.displayName,
      pulseRole: person.pulseRole,
      city: person.city,
      points,
    };
  });
}
