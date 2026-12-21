/**
 * Leaderboard scores. Pure: the route loads facts, this file turns them into chart points.
 *
 * City Admins: peer-relative within the bucket. Orders and all-targets-done sit on top of 100.
 * Engineers: scored against a diligent baseline (full attendance + assigned targets cleared).
 * Extra features shipped (tasks past that bar) sit on top of 100, same idea as admin orders.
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
  /** Engineer-only: weight for tasks shipped past the diligent assigned-target bar. */
  featuresBonus: number;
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

function dayBuckets(from: string, to: string, today: string, labelWithDate: boolean): Bucket[] {
  return expectedReportingDaysBetween(from, to)
    .filter((date) => date <= today)
    .map((date) => ({
      from: date,
      to: date,
      label: labelWithDate ? `${dayLabel(date)} ${Number(date.slice(8))}` : dayLabel(date),
      day: true,
    }));
}

export function bucketsFor(period: LeaderboardPeriod, today: string): Bucket[] {
  const bounds = periodBounds(period, today);
  if (period === 'week') {
    return dayBuckets(mondayOf(today), saturdayOf(mondayOf(today)), today, false);
  }
  // Month stays daily so a single active week does not flatten into a straight line.
  if (period === 'month') {
    return dayBuckets(bounds.from, bounds.to, today, true);
  }
  if (period === 'quarter') {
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

/** Synthetic peer: finishes every reporting day on time and clears every assigned weekly target. */
export const DILIGENT_ENGINEER_ID = '__diligent_engineer__';
export const DILIGENT_ENGINEER_NAME = 'Diligent baseline';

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

type RawWithTargets = Raw & { targetsTotal: number };

function featuresShipped(row: Raw, diligent: Raw): number {
  return Math.max(0, row.tasksDone - diligent.tasksDone);
}

/**
 * Engineers are scored against a diligent baseline, not against an empty peer set.
 * Base 100 = full attendance + on-time + clearing the assigned target load (capped).
 * featuresBonus (up to 15) mirrors city-admin ordersBonus for work shipped past that bar.
 */
function scoreEngineer(
  row: Raw,
  diligent: Raw,
  peerFeatureExtras: number[],
): { score: number; featuresBonus: number } {
  const includeTasks = diligent.tasksDone > 0 || row.tasksDone > 0;
  const taskBar = Math.max(diligent.tasksDone, 1);
  const taskScore = includeTasks ? 65 * Math.min(1, row.tasksDone / taskBar) : 0;
  const extra = featuresShipped(row, diligent);
  const featuresBonus = 15 * share(extra, Math.max(0, ...peerFeatureExtras, extra));
  const score = 20 * daysRatio(row) + 15 * onTimeRatio(row) + taskScore + featuresBonus + row.targetsBonus;
  return { score, featuresBonus };
}

function assignedTargets(rows: RawWithTargets[]): number {
  return Math.max(0, ...rows.map((r) => r.targetsTotal));
}

function diligentEngineerRaw(bucket: Bucket, engineerRows: RawWithTargets[], today: string): Raw {
  const to = bucket.to > today ? today : bucket.to;
  const expected = expectedReportingDaysBetween(bucket.from, to).length;
  const includeWeekly = !bucket.day || bucket.from === saturdayOf(mondayOf(bucket.from));
  const assigned = assignedTargets(engineerRows);
  // On Saturdays / week buckets, diligent clears the assigned target load (at least 1 unit of shipped work).
  const taskLoad = includeWeekly ? Math.max(assigned, 1) : 0;
  return {
    userId: DILIGENT_ENGINEER_ID,
    daysSubmitted: expected,
    daysExpected: expected,
    onTime: expected,
    merchantsSignedUp: 0,
    couriersRecruited: 0,
    socialPosts: 0,
    ordersCompleted: 0,
    tasksDone: taskLoad,
    targetsBonus: includeWeekly && assigned > 0 ? 10 : 0,
  };
}

function roundScore(value: number): number {
  return Math.round(value * 10) / 10;
}

function rawWithTargets(
  person: LeaderboardFacts['people'][number],
  bucket: Bucket,
  facts: LeaderboardFacts,
  today: string,
): RawWithTargets {
  const base = rawFor(person, bucket, facts, today);
  const weeks = facts.weeks.filter((w) => w.userId === person.userId && weekInBucket(w.weekStart, bucket));
  const targetsTotal = weeks.reduce((sum, w) => sum + w.targetsTotal, 0);
  return { ...base, targetsTotal };
}

function pointFrom(
  bucket: Bucket,
  mine: Raw,
  score: number,
  bonuses: { ordersBonus?: number; featuresBonus?: number },
): LeaderboardPoint {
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
    ordersBonus: roundScore(bonuses.ordersBonus ?? 0),
    featuresBonus: roundScore(bonuses.featuresBonus ?? 0),
  };
}

export function buildLeaderboard(facts: LeaderboardFacts, period: LeaderboardPeriod, today: string): LeaderboardSeries[] {
  const buckets = bucketsFor(period, today);
  const active = facts.people.filter((p) => p.pulseRole === 'city_admin' || p.pulseRole === 'engineer');
  const engineers = active.filter((p) => p.pulseRole === 'engineer');

  const series = active.map((person) => {
    const peers = active.filter((p) => p.pulseRole === person.pulseRole);
    const points = buckets.map((bucket) => {
      if (person.pulseRole === 'city_admin') {
        const rows = peers.map((peer) => rawFor(peer, bucket, facts, today));
        const mine = rows.find((r) => r.userId === person.userId)!;
        const scored = scoreCity(mine, rows);
        return pointFrom(bucket, mine, scored.score, { ordersBonus: scored.ordersBonus });
      }

      const rows = peers.map((peer) => rawWithTargets(peer, bucket, facts, today));
      const mine = rows.find((r) => r.userId === person.userId)!;
      const diligent = diligentEngineerRaw(bucket, rows, today);
      const peerExtras = rows.map((r) => featuresShipped(r, diligent));
      const scored = scoreEngineer(mine, diligent, peerExtras);
      return pointFrom(bucket, mine, scored.score, { featuresBonus: scored.featuresBonus });
    });
    return {
      userId: person.userId,
      displayName: person.displayName,
      pulseRole: person.pulseRole,
      city: person.city,
      points,
    };
  });

  if (engineers.length > 0) {
    series.push({
      userId: DILIGENT_ENGINEER_ID,
      displayName: DILIGENT_ENGINEER_NAME,
      pulseRole: 'engineer',
      city: null,
      points: buckets.map((bucket) => {
        const rows = engineers.map((peer) => rawWithTargets(peer, bucket, facts, today));
        const diligent = diligentEngineerRaw(bucket, rows, today);
        const peerExtras = rows.map((r) => featuresShipped(r, diligent));
        const scored = scoreEngineer(diligent, diligent, peerExtras);
        return pointFrom(bucket, diligent, scored.score, { featuresBonus: scored.featuresBonus });
      }),
    });
  }

  return series;
}
