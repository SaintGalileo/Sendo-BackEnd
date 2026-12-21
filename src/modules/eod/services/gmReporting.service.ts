/**
 * MD reporting: overview, MD Home and person history. Runs with the MD's user-scoped client, so
 * RLS already allows all rows. The route also requires MD, and the database re-checks is_gm().
 *
 * Every figure carries a source label so the UI can show what is submitted, what is calculated,
 * what is missing and what is unavailable. Missing data is never converted into zero.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { CITIES, City, NONE_TEXT, PulseRole } from '../eod.constants';
import { toEodError } from '../eod.errors';
import {
  computeCoverage,
  sinceLaunchWindow,
  PulseCoverage,
  priorityTiming,
  PriorityTiming,
  weeklyDisplayStatus,
  WeeklyDisplayStatus,
} from '../coverage';
import {
  formatLagosDate,
  lagosDateOf,
  expectedReportingDaysBetween,
  saturdayOf,
  expectedWeekStartsBetween,
  weeklyDueAt,
} from '../lagosTime';
import type { ReportFilters } from '../eod.validation';
import { ensureAuthUserId } from './authUserMirror.service';
import { DailyPulse, PULSE_COLUMNS, withPulseAuditNames } from './dailyPulse.service';
import { ordersCompletedForCity, WeeklyReport, withWeeklyAuditNames } from './weeklyReport.service';
import { GmPriority, PRIORITY_COLUMNS } from './gmPriority.service';

export interface RosterMember {
  id: string;
  user_id: string;
  pulse_role: PulseRole;
  city: City | null;
  display_name: string;
  active: boolean;
}

export type MetricSource = 'submitted' | 'calculated' | 'missing' | 'unavailable';

export interface SummaryMetric {
  key: string;
  label: string;
  value: number | null;
  source: MetricSource;
  change: number | null;
}

export interface TrendPoint {
  weekStart: string;
  weekEnd: string;
  expectedDays: number;
  submittedDays: number;
  merchants_contacted: number | null;
  merchants_signed_up: number | null;
  couriers_contacted: number | null;
  couriers_recruited: number | null;
  orders_completed: number | null;
  social_media_posts: number | null;
  engineer_entries: number | null;
}

export interface Flag {
  kind: 'slowed' | 'issue' | 'challenge' | 'blocker' | 'gm_note' | 'duplicate_claim';
  userId: string;
  displayName: string;
  date: string;
  text: string;
}

export interface PersonSummary {
  userId: string;
  teamMemberId: string;
  displayName: string;
  pulseRole: PulseRole;
  city: City | null;
  active: boolean;
  coverage: PulseCoverage;
  totals: Record<string, number | null>;
  totalsSource: Record<string, MetricSource>;
  latestSubmitted: DailyPulse | null;
  weeks: Array<{
    weekStart: string;
    status: WeeklyDisplayStatus;
    dueAt: string;
    report: WeeklyReport | null;
    /** Delivered orders in this admin's city that week (City Admins only). Null when unavailable. */
    ordersCompleted: number | null;
    /** Published MD targets assigned to this person for the week. */
    targets: { total: number; done: number };
  }>;
}

export interface GmOverview {
  generatedAt: string;
  timezone: 'Africa/Lagos';
  today: string;
  filters: { from: string; to: string; person: string | null; city: City | null; role: PulseRole | null };
  summary: {
    metrics: SummaryMetric[];
    coverage: {
      expected: number;
      submitted: number;
      missing: number;
      due: number;
      overdue: number;
      late: number;
      percentage: number | null;
    };
    overdueWeeklyReports: number;
    missingDays: number;
    priorities: { total: number; notStarted: number; inProgress: number; done: number; overdue: number; dueSoon: number };
  };
  people: PersonSummary[];
  trend: TrendPoint[];
  missingDays: Array<{ userId: string; displayName: string; date: string }>;
  overdueWeeklyReports: Array<{ userId: string; displayName: string; weekStart: string; dueAt: string }>;
  flags: Flag[];
  priorities: Array<GmPriority & { timing: PriorityTiming; assignee: { display_name: string; pulse_role: string; city: string | null } | null }>;
  pulses: Array<DailyPulse & { displayName: string }>;
  weeklyReports: Array<WeeklyReport & { displayName: string }>;
}

const CITY_ADMIN_METRICS = [
  'merchants_contacted',
  'merchants_signed_up',
  'couriers_contacted',
  'couriers_recruited',
] as const;

const METRIC_LABELS: Record<string, string> = {
  engineer_entries: 'Engineer daily entries',
  submittedDays: 'Person-days submitted',
  merchants_contacted: 'Merchants Contacted',
  merchants_signed_up: 'Merchants Signed Up',
  couriers_contacted: 'Couriers Contacted',
  couriers_recruited: 'Couriers Recruited',
  orders_completed: 'Orders Completed',
};

const WEEKLY_CONCURRENCY = 8;

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

function sumOrNull(values: Array<number | null | undefined>): number | null {
  const present = values.filter((v): v is number => typeof v === 'number');
  return present.length ? present.reduce((a, b) => a + b, 0) : null;
}

function changeBetweenLastTwo(series: Array<number | null>): number | null {
  const present = series.map((v, i) => ({ v, i })).filter((x): x is { v: number; i: number } => x.v !== null);
  if (present.length < 2) return null;
  return present[present.length - 1].v - present[present.length - 2].v;
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function loadRoster(client: SupabaseClient, filters: Partial<ReportFilters>): Promise<RosterMember[]> {
  let query = client
    .from('team_members')
    .select('id, user_id, pulse_role, city, display_name, active')
    .order('display_name', { ascending: true });
  if (filters.personUserId) query = query.eq('user_id', filters.personUserId);
  if (filters.pulseRole) query = query.eq('pulse_role', filters.pulseRole);
  // City filter: City Admins in that city. When role is empty or engineer, keep engineers
  // (city is null) alongside city-filtered admins.
  if (filters.city) {
    if (filters.pulseRole === 'city_admin') {
      query = query.eq('city', filters.city);
    } else if (filters.pulseRole === 'engineer') {
      // Engineers have no city; city filter alone would drop them.
      query = query.is('city', null);
    } else {
      query = query.or(`city.eq.${filters.city},pulse_role.eq.engineer`);
    }
  }
  const { data, error } = await query;
  if (error) throw toEodError(error);
  return (data ?? []) as RosterMember[];
}

export interface RosterInput {
  pulse_role: PulseRole;
  city: City | null;
  display_name: string;
  active: boolean;
}

/** Adds or updates a roster entry. The database trigger refuses users who are not admins. */
export async function upsertRosterMember(
  client: SupabaseClient,
  userId: string,
  input: RosterInput,
): Promise<RosterMember> {
  // Keep auth.users in sync so later MD edits of this person do not fail the audit FK.
  await ensureAuthUserId(userId);

  const { data, error } = await client
    .from('team_members')
    .upsert({ user_id: userId, ...input }, { onConflict: 'user_id' })
    .select('id, user_id, pulse_role, city, display_name, active')
    .single();
  if (error) throw toEodError(error);
  return data as RosterMember;
}

async function fetchPulses(client: SupabaseClient, userIds: string[], from: string, to: string): Promise<DailyPulse[]> {
  if (!userIds.length) return [];
  const { data, error } = await client
    .from('daily_pulses')
    .select(PULSE_COLUMNS)
    .in('user_id', userIds)
    .gte('report_date', from)
    .lte('report_date', to)
    .order('report_date', { ascending: true });
  if (error) throw toEodError(error);
  return withPulseAuditNames(client, (data ?? []) as DailyPulse[]);
}

async function fetchWeeklies(client: SupabaseClient, userIds: string[], weekStarts: string[]): Promise<WeeklyReport[]> {
  if (!userIds.length || !weekStarts.length) return [];
  const { data, error } = await client
    .from('weekly_reports')
    .select('*')
    .in('user_id', userIds)
    .in('week_start_date', weekStarts);
  if (error) throw toEodError(error);
  return withWeeklyAuditNames(client, (data ?? []) as WeeklyReport[]);
}

async function fetchPriorities(
  client: SupabaseClient,
  teamIds: string[],
  weekStarts: string[],
): Promise<Array<GmPriority & { assignee: { display_name: string; pulse_role: string; city: string | null } | null }>> {
  if (!teamIds.length || !weekStarts.length) return [];
  const { data, error } = await client
    .from('gm_priorities')
    .select(`${PRIORITY_COLUMNS}, assignee:team_members!gm_priorities_assignee_id_fkey(display_name, pulse_role, city)`)
    .in('assignee_id', teamIds)
    .in('week_start_date', weekStarts)
    .order('deadline_at', { ascending: true });
  if (error) throw toEodError(error);
  return (data ?? []) as never;
}

/** Orders completed per city per week, clamped to the requested range. Null means unavailable. */
async function fetchOrdersByCityWeek(
  client: SupabaseClient,
  cities: City[],
  weekStarts: string[],
  from: string,
  to: string,
  today: string,
): Promise<Map<string, number | null>> {
  const jobs: Array<{ city: City; weekStart: string; from: string; to: string }> = [];
  for (const city of cities) {
    for (const weekStart of weekStarts) {
      const start = weekStart > from ? weekStart : from;
      const weekEnd = saturdayOf(weekStart);
      const end = weekEnd < to ? weekEnd : to;
      if (start > end || start > today) continue;
      jobs.push({ city, weekStart, from: start, to: end });
    }
  }
  const results = await mapWithConcurrency(jobs, WEEKLY_CONCURRENCY, (job) =>
    ordersCompletedForCity(client, job.city, job.from, job.to),
  );
  const map = new Map<string, number | null>();
  jobs.forEach((job, i) => map.set(`${job.city}|${job.weekStart}`, results[i]));
  return map;
}

function flagsFor(member: RosterMember, pulses: DailyPulse[], weeklies: WeeklyReport[]): Flag[] {
  const flags: Flag[] = [];
  const name = member.display_name;
  for (const p of pulses) {
    if (p.issues_faced && p.issues_faced.trim() && p.issues_faced !== NONE_TEXT) {
      flags.push({ kind: 'issue', userId: member.user_id, displayName: name, date: p.report_date, text: p.issues_faced });
    }
    if (p.challenges && p.challenges.trim() && p.challenges !== NONE_TEXT) {
      flags.push({ kind: 'challenge', userId: member.user_id, displayName: name, date: p.report_date, text: p.challenges });
    }
    if (p.gm_note && p.gm_note.trim()) {
      flags.push({ kind: 'gm_note', userId: member.user_id, displayName: name, date: p.report_date, text: p.gm_note.trim() });
    }
  }
  for (const w of weeklies) {
    if (w.gm_note && w.gm_note.trim()) {
      flags.push({ kind: 'gm_note', userId: member.user_id, displayName: name, date: w.week_start_date, text: w.gm_note.trim() });
    }
    if (w.status !== 'submitted') continue;
    if (w.slowed_progress && w.slowed_progress.trim()) {
      flags.push({ kind: 'slowed', userId: member.user_id, displayName: name, date: w.week_start_date, text: w.slowed_progress });
    }
    if (w.blockers && w.blockers.trim() && w.blockers !== NONE_TEXT) {
      flags.push({ kind: 'blocker', userId: member.user_id, displayName: name, date: w.week_start_date, text: w.blockers });
    }
    for (const issue of w.weekly_issues ?? []) {
      if (!issue.recurring) continue;
      flags.push({
        kind: 'issue',
        userId: member.user_id,
        displayName: name,
        date: w.week_start_date,
        text: `Recurring: ${issue.text}`,
      });
    }
    for (const task of w.task_status ?? []) {
      if (task.status !== 'blocked') continue;
      flags.push({
        kind: 'blocker',
        userId: member.user_id,
        displayName: name,
        date: w.week_start_date,
        text: `${task.title}: ${task.note ?? ''}`.trim(),
      });
    }
  }
  return flags;
}

/**
 * Same merchant/courier claimed by two or more City Admins on the same reporting day.
 * Both claims stay on the pulses; this only flags the overlap for the MD.
 */
function duplicateClaimFlags(
  pulses: DailyPulse[],
  nameByUser: Map<string, string>,
): Flag[] {
  type Claim = { userId: string; entityName: string };
  const byKey = new Map<string, Claim[]>();

  for (const pulse of pulses) {
    if (pulse.pulse_role !== 'city_admin') continue;
    const merchantNames = new Map(
      (pulse.merchant_signed_up_entities ?? []).map((e) => [e.id, e.name]),
    );
    for (const id of pulse.merchant_signed_up_ids ?? []) {
      const key = `merchant|${pulse.report_date}|${id}`;
      const list = byKey.get(key) ?? [];
      if (!list.some((c) => c.userId === pulse.user_id)) {
        list.push({ userId: pulse.user_id, entityName: merchantNames.get(id) ?? 'Unknown store' });
        byKey.set(key, list);
      }
    }
    const courierNames = new Map(
      (pulse.courier_recruited_entities ?? []).map((e) => [e.id, e.name]),
    );
    for (const id of pulse.courier_recruited_ids ?? []) {
      const key = `courier|${pulse.report_date}|${id}`;
      const list = byKey.get(key) ?? [];
      if (!list.some((c) => c.userId === pulse.user_id)) {
        list.push({ userId: pulse.user_id, entityName: courierNames.get(id) ?? 'Unknown courier' });
        byKey.set(key, list);
      }
    }
  }

  const flags: Flag[] = [];
  for (const [key, claimants] of byKey) {
    if (claimants.length < 2) continue;
    const [kind, date] = key.split('|');
    const entityLabel = kind === 'merchant' ? 'Store' : 'Courier';
    const entityName = claimants[0]?.entityName ?? 'Unknown';
    const names = claimants.map((c) => nameByUser.get(c.userId) ?? 'Unknown').join(', ');
    flags.push({
      kind: 'duplicate_claim',
      userId: claimants[0].userId,
      displayName: entityName,
      date,
      text: `${entityLabel} claimed by ${names}`,
    });
  }
  return flags;
}

export async function buildGmOverview(
  client: SupabaseClient,
  filters: ReportFilters,
  now: Date,
): Promise<GmOverview> {
  const today = lagosDateOf(now);
  const roster = await loadRoster(client, filters);
  const userIds = roster.map((m) => m.user_id);
  const teamIds = roster.map((m) => m.id);
  const weekStarts = expectedWeekStartsBetween(filters.from, filters.to);
  const rosterCities = [...new Set(roster.map((m) => m.city).filter((c): c is City => c !== null))];
  const ordersCities = rosterCities.filter((c) => !filters.city || c === filters.city);

  const [pulses, weeklies, priorities, orders] = await Promise.all([
    fetchPulses(client, userIds, filters.from, filters.to),
    fetchWeeklies(client, userIds, weekStarts),
    fetchPriorities(client, teamIds, weekStarts),
    fetchOrdersByCityWeek(client, ordersCities, weekStarts, filters.from, filters.to, today),
  ]);

  const nameByUser = new Map(roster.map((m) => [m.user_id, m.display_name]));
  const pulsesByUser = groupBy(pulses, (p) => p.user_id);
  const weekliesByUser = groupBy(weeklies, (w) => w.user_id);

  const people: PersonSummary[] = roster.map((member) => {
    const userPulses = pulsesByUser.get(member.user_id) ?? [];
    const userWeeklies = weekliesByUser.get(member.user_id) ?? [];
    const coverage = computeCoverage(
      filters.from,
      filters.to,
      new Set(userPulses.map((p) => p.report_date)),
      now,
      new Set(userPulses.filter((p) => p.submitted_late).map((p) => p.report_date)),
    );

    const totals: Record<string, number | null> = {};
    const totalsSource: Record<string, MetricSource> = {};
    if (member.pulse_role === 'city_admin') {
      for (const key of CITY_ADMIN_METRICS) {
        totals[key] = sumOrNull(userPulses.map((p) => p[key]));
        totalsSource[key] = totals[key] === null ? 'missing' : 'submitted';
      }
      const cityOrders = member.city ? weekStarts.map((ws) => orders.get(`${member.city}|${ws}`) ?? null) : [];
      totals.orders_completed = sumOrNull(cityOrders);
      totalsSource.orders_completed = totals.orders_completed === null ? 'unavailable' : 'calculated';
    } else {
      totals.entries = userPulses.length;
      totalsSource.entries = userPulses.length ? 'submitted' : 'missing';
    }

    const weeks = weekStarts.map((weekStart) => {
      const report = userWeeklies.find((w) => w.week_start_date === weekStart) ?? null;
      const myTargets = priorities.filter(
        (p) => p.assignee_id === member.id && p.week_start_date === weekStart && p.is_published,
      );
      return {
        weekStart,
        status: weeklyDisplayStatus(weekStart, report?.status ?? null, now),
        dueAt: weeklyDueAt(weekStart).toISOString(),
        report,
        ordersCompleted:
          member.pulse_role === 'city_admin' && member.city ? (orders.get(`${member.city}|${weekStart}`) ?? null) : null,
        targets: { total: myTargets.length, done: myTargets.filter((p) => p.status === 'done').length },
      };
    });

    return {
      userId: member.user_id,
      teamMemberId: member.id,
      displayName: member.display_name,
      pulseRole: member.pulse_role,
      city: member.city,
      active: member.active,
      coverage,
      totals,
      totalsSource,
      latestSubmitted: userPulses.length ? userPulses[userPulses.length - 1] : null,
      weeks,
    };
  });

  const trend: TrendPoint[] = weekStarts.map((weekStart) => {
    const weekEnd = saturdayOf(weekStart);
    const start = weekStart > filters.from ? weekStart : filters.from;
    const end = weekEnd < filters.to ? weekEnd : filters.to;
    const weekPulses = pulses.filter((p) => p.report_date >= weekStart && p.report_date <= weekEnd);
    const cityAdminPulses = weekPulses.filter((p) => p.pulse_role === 'city_admin');
    const engineerPulses = weekPulses.filter((p) => p.pulse_role === 'engineer');
    const cityOrderValues = ordersCities.map((c) => orders.get(`${c}|${weekStart}`) ?? null);
    const weekCityReports = weeklies.filter((w) => {
      if (w.week_start_date !== weekStart) return false;
      const member = roster.find((m) => m.user_id === w.user_id);
      return member?.pulse_role === 'city_admin';
    });
    // Person-days: calendar reporting days × people in the filtered roster (not calendar days alone).
    const calendarDays = start <= end ? expectedReportingDaysBetween(start, end).length : 0;
    const expectedPersonDays = calendarDays * roster.length;
    return {
      weekStart,
      weekEnd,
      expectedDays: expectedPersonDays,
      submittedDays: weekPulses.length,
      merchants_contacted: sumOrNull(cityAdminPulses.map((p) => p.merchants_contacted)),
      merchants_signed_up: sumOrNull(cityAdminPulses.map((p) => p.merchants_signed_up)),
      couriers_contacted: sumOrNull(cityAdminPulses.map((p) => p.couriers_contacted)),
      couriers_recruited: sumOrNull(cityAdminPulses.map((p) => p.couriers_recruited)),
      orders_completed: sumOrNull(cityOrderValues),
      social_media_posts: sumOrNull(weekCityReports.map((w) => w.social_media_post_count)),
      engineer_entries: engineerPulses.length ? engineerPulses.length : null,
    };
  });

  const trendSeries = (key: keyof TrendPoint) => trend.map((t) => t[key] as number | null);
  const roleFilter = filters.pulseRole;
  const metricKeys: string[] =
    roleFilter === 'engineer'
      ? ['engineer_entries', 'submittedDays']
      : roleFilter === 'city_admin'
        ? [...CITY_ADMIN_METRICS, 'orders_completed']
        : [...CITY_ADMIN_METRICS, 'orders_completed', 'engineer_entries'];
  const metrics: SummaryMetric[] = metricKeys.map((key) => {
    const series = trendSeries(key as keyof TrendPoint);
    const value =
      key === 'submittedDays'
        ? series.reduce<number | null>((acc, n) => (typeof n === 'number' ? (acc ?? 0) + n : acc), null)
        : sumOrNull(series);
    let source: MetricSource = 'missing';
    if (key === 'orders_completed') {
      source = value === null ? 'unavailable' : 'calculated';
    } else if (value !== null) {
      source = 'submitted';
    }
    return { key, label: METRIC_LABELS[key] ?? key, value, source, change: changeBetweenLastTwo(series) };
  });

  const missingDays = people
    .flatMap((p) => p.coverage.missingDates.map((date) => ({ userId: p.userId, displayName: p.displayName, date })))
    .sort((a, b) => (a.date < b.date ? 1 : -1));

  const overdueWeeklyReports = people
    .flatMap((p) =>
      p.weeks
        .filter((w) => w.status === 'overdue')
        .map((w) => ({ userId: p.userId, displayName: p.displayName, weekStart: w.weekStart, dueAt: w.dueAt })),
    )
    .sort((a, b) => (a.weekStart < b.weekStart ? 1 : -1));

  const flags = [
    ...roster.flatMap((m) => flagsFor(m, pulsesByUser.get(m.user_id) ?? [], weekliesByUser.get(m.user_id) ?? [])),
    ...duplicateClaimFlags(pulses, nameByUser),
  ]
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, 200);

  const priorityRows = priorities.map((p) => ({
    ...p,
    timing: priorityTiming(new Date(p.deadline_at), p.status, now),
  }));
  const priorityCounts = {
    total: priorityRows.length,
    notStarted: priorityRows.filter((p) => p.status === 'not_started').length,
    inProgress: priorityRows.filter((p) => p.status === 'in_progress').length,
    done: priorityRows.filter((p) => p.status === 'done').length,
    overdue: priorityRows.filter((p) => p.timing === 'overdue').length,
    dueSoon: priorityRows.filter((p) => p.timing === 'due_soon').length,
  };

  const coverageTotals = people.reduce(
    (acc, p) => ({
      expected: acc.expected + p.coverage.expected,
      submitted: acc.submitted + p.coverage.submitted,
      missing: acc.missing + p.coverage.missing,
      due: acc.due + p.coverage.due,
      overdue: acc.overdue + p.coverage.overdue,
      late: acc.late + p.coverage.late,
    }),
    { expected: 0, submitted: 0, missing: 0, due: 0, overdue: 0, late: 0 },
  );
  const closed = coverageTotals.submitted + coverageTotals.missing;

  return {
    generatedAt: now.toISOString(),
    timezone: 'Africa/Lagos',
    today,
    filters: {
      from: filters.from,
      to: filters.to,
      person: filters.personUserId ?? null,
      city: filters.city ?? null,
      role: filters.pulseRole ?? null,
    },
    summary: {
      metrics,
      coverage: {
        ...coverageTotals,
        percentage: closed === 0 ? null : Math.round((coverageTotals.submitted / closed) * 100),
      },
      overdueWeeklyReports: overdueWeeklyReports.length,
      missingDays: missingDays.length,
      priorities: priorityCounts,
    },
    people,
    trend,
    missingDays,
    overdueWeeklyReports,
    flags,
    priorities: priorityRows,
    pulses: pulses.map((p) => ({ ...p, displayName: nameByUser.get(p.user_id) ?? 'Unknown' })),
    weeklyReports: weeklies.map((w) => ({ ...w, displayName: nameByUser.get(w.user_id) ?? 'Unknown' })),
  };
}

/** MD Home: everything since launch at a glance, plus every open priority (not only the current week). */
export async function buildGmHome(client: SupabaseClient, now: Date) {
  const window = sinceLaunchWindow(now);
  const overview = await buildGmOverview(
    client,
    { from: window.from, to: window.to },
    now,
  );
  const { data, error } = await client
    .from('gm_priorities')
    .select(`${PRIORITY_COLUMNS}, assignee:team_members!gm_priorities_assignee_id_fkey(display_name, pulse_role, city)`)
    .neq('status', 'done')
    .order('deadline_at', { ascending: true })
    .limit(100);
  if (error) throw toEodError(error);
  const openPriorities = ((data ?? []) as Array<GmPriority & { assignee: unknown }>).map((p) => ({
    ...p,
    timing: priorityTiming(new Date(p.deadline_at), p.status, now),
  }));

  const today = lagosDateOf(now);
  return {
    overview,
    openPriorities,
    missingToday: overview.people
      .filter((p) => p.coverage.days.some((d) => d.date === today && d.status === 'overdue'))
      .map((p) => p.displayName),
    todayLabel: formatLagosDate(today),
  };
}

/** Full daily and weekly history for one person (the drill-down). */
export async function buildPersonHistory(
  client: SupabaseClient,
  userId: string,
  filters: ReportFilters,
  now: Date,
) {
  const overview = await buildGmOverview(client, { ...filters, personUserId: userId }, now);
  const person = overview.people[0] ?? null;
  return {
    person,
    pulses: overview.pulses,
    weeklyReports: overview.weeklyReports,
    weeks: person?.weeks ?? [],
    coverage: person?.coverage ?? null,
    trend: overview.trend,
    filters: overview.filters,
    generatedAt: overview.generatedAt,
  };
}