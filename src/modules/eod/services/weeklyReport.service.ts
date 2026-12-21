/**
 * Weekly reports and the weekly view (roll-up, coverage, Sunday review state).
 * Roll-ups are read from the eod_pulse_week_rollups view and are never stored here.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EARLIEST_REPORT_DATE, PulseRole } from '../eod.constants';
import { EodHttpError, toEodError } from '../eod.errors';
import { computeCoverage, weeklyDisplayStatus, WeeklyDisplayStatus } from '../coverage';
import {
  isMonday,
  lagosDateOf,
  mondayOf,
  saturdayOf,
  sundayOf,
  weeklyDueAt,
} from '../lagosTime';
import { loggedByName, resolveUserDisplayNames } from './auditNames.service';
import { DailyPulse, listOwnPulses } from './dailyPulse.service';
import { GmPriority, listMyPublishedPriorities } from './gmPriority.service';

export interface WeeklyReport {
  id: string;
  user_id: string;
  pulse_role: PulseRole;
  city: string | null;
  week_start_date: string;
  status: 'draft' | 'submitted';
  submitted_at: string | null;
  version: number;
  couriers_verified: number | null;
  social_media_post_count: number | null;
  social_media_links: string[];
  slowed_progress: string | null;
  /** Retired in favour of the three fields below. Kept for history. */
  tried_worked_failed: string | null;
  what_i_tried: string | null;
  what_worked: string | null;
  what_did_not_work: string | null;
  weekly_issues: Array<{ text: string; recurring: boolean }>;
  /** First submitted after the Sunday 21:00 marker. Set by the database. */
  submitted_late: boolean;
  task_status: Array<{ title: string; status: string; note?: string | null }> | null;
  outstanding_work: string | null;
  blockers: string | null;
  next_week_priorities: string | null;
  /** Optional notes when work happened on Sunday (review day). */
  sunday_extras: string | null;
  gm_note?: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  created_at: string;
  updated_at: string;
  /** Present when created_by is someone other than the employee (usually the MD). */
  logged_by_name?: string | null;
}

const WEEKLY_COLUMNS = '*';

/** Drop undefined keys and legacy write fields so updates never wipe outstanding_work/blockers. */
function stripUnsetWeeklyFields(fields: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'outstanding_work' || key === 'blockers') continue;
    next[key] = value;
  }
  return next;
}

/**
 * Returns the reason a week cannot be recorded, or null when it can. A roster member records only the
 * current week: once the week is over, only the MD can change it. The launch floor and the future-week
 * rule apply to everyone. The database enforces the same rules.
 */
export function weekProblem(weekStart: string, now: Date, options: { gm?: boolean } = {}): string | null {
  if (!isMonday(weekStart)) return 'The reporting week must start on a Monday.';
  if (sundayOf(weekStart) < EARLIEST_REPORT_DATE) return 'Reports can be recorded from 2 December 2026.';
  const currentMonday = mondayOf(lagosDateOf(now));
  if (weekStart > currentMonday) return 'You cannot submit a report for a future week.';
  if (!options.gm && weekStart < currentMonday) return 'This week is over. Only the MD can change it.';
  return null;
}

/**
 * Throws when a week cannot be recorded. The MD may act on any week from the launch floor onwards,
 * but never on a future week. The database enforces the same rules.
 */
export function assertWeekAllowed(weekStart: string, now: Date, options: { gm?: boolean } = {}): void {
  const problem = weekProblem(weekStart, now, options);
  if (problem) throw new EodHttpError(422, problem);
}

/** One user's report for one week. The explicit user filter matters for the MD, who can read every row. */
export async function getWeeklyReportForUser(
  client: SupabaseClient,
  userId: string,
  weekStart: string,
): Promise<WeeklyReport | null> {
  const { data, error } = await client
    .from('weekly_reports')
    .select(WEEKLY_COLUMNS)
    .eq('user_id', userId)
    .eq('week_start_date', weekStart)
    .maybeSingle();
  if (error) throw toEodError(error);
  return (data as WeeklyReport | null) ?? null;
}

/**
 * MD-only note on an existing weekly report. Does not create the report — it must already be logged.
 */
export async function setWeeklyGmNote(
  client: SupabaseClient,
  args: { userId: string; weekStart: string; gmNote: string | null },
): Promise<WeeklyReport> {
  const { data, error } = await client
    .from('weekly_reports')
    .update({ gm_note: args.gmNote })
    .eq('user_id', args.userId)
    .eq('week_start_date', args.weekStart)
    .select(WEEKLY_COLUMNS)
    .maybeSingle();
  if (error) throw toEodError(error);
  if (!data) throw new EodHttpError(404, 'No weekly report is logged for that week yet.');
  return data as WeeklyReport;
}

/** A submitted weekly report needs every published target marked done for review or not achieved. */
async function assertWeeklyTargetsClosed(client: SupabaseClient, userId: string, weekStart: string): Promise<void> {
  const { data, error } = await client
    .from('gm_priorities')
    .select('title, status, miss_reason')
    .eq('assignee_user_id', userId)
    .eq('week_start_date', weekStart)
    .eq('is_published', true);
  if (error) throw toEodError(error);
  const open = ((data ?? []) as Array<{ title: string; status: string; miss_reason: string | null }>).filter((row) => {
    if (row.status === 'pending_review' || row.status === 'done') return false;
    if (row.status === 'not_achieved' && (row.miss_reason ?? '').trim().length >= 3) return false;
    return true;
  });
  if (open.length === 0) return;
  const titles = open.map((row) => row.title).join(', ');
  throw new EodHttpError(
    422,
    `Before you submit, mark each target done for review or say why it could not be achieved: ${titles}.`,
  );
}

/**
 * Inserts the first version, or updates with an optimistic-lock check on `version`. A stale
 * version (someone else saved first) returns 409 rather than overwriting their changes.
 */
export async function saveOwnWeeklyReport(
  client: SupabaseClient,
  args: {
    userId: string;
    weekStart: string;
    fields: Record<string, unknown>;
    expectedVersion?: number;
  },
): Promise<WeeklyReport> {
  const existing = await getWeeklyReportForUser(client, args.userId, args.weekStart);

  if (existing && args.expectedVersion === undefined) {
    throw new EodHttpError(422, 'Send the current version number to update this report.', {
      currentVersion: existing.version,
    });
  }

  const fields = stripUnsetWeeklyFields(args.fields);
  if (fields.status === 'submitted') {
    await assertWeeklyTargetsClosed(client, args.userId, args.weekStart);
  }

  if (!existing) {
    const { data, error } = await client
      .from('weekly_reports')
      .insert({ user_id: args.userId, week_start_date: args.weekStart, ...fields })
      .select(WEEKLY_COLUMNS)
      .single();
    if (error) throw toEodError(error);
    return data as WeeklyReport;
  }

  if (args.expectedVersion !== existing.version) {
    throw new EodHttpError(409, 'This report was updated elsewhere. Reload to see the latest version.', {
      currentVersion: existing.version,
    });
  }

  const { data, error } = await client
    .from('weekly_reports')
    .update(fields)
    .eq('id', existing.id)
    .eq('version', args.expectedVersion)
    .select(WEEKLY_COLUMNS)
    .maybeSingle();
  if (error) throw toEodError(error);
  if (!data) {
    throw new EodHttpError(409, 'This report was updated elsewhere. Reload to see the latest version.');
  }
  return data as WeeklyReport;
}

/** Calls the narrow SECURITY DEFINER helper; it checks the caller's city or MD status itself. */
export async function ordersCompletedForCity(
  client: SupabaseClient,
  city: string,
  from: string,
  to: string,
): Promise<number | null> {
  const { data, error } = await client.rpc('eod_orders_completed', { p_city: city, p_from: from, p_to: to });
  if (error) {
    // A non-permitted city means "not applicable" for this caller rather than a server failure.
    if (error.code === '42501') return null;
    throw toEodError(error);
  }
  return typeof data === 'number' ? data : null;
}

export interface WeeklyView {
  weekStart: string;
  weekEnd: string;
  timezone: 'Africa/Lagos';
  dueAt: string;
  status: WeeklyDisplayStatus;
  review: {
    isSundayReviewDay: boolean;
    submitted: boolean;
    message: string;
  };
  report: WeeklyReport | null;
  coverage: {
    days: Array<{ date: string; status: string; late: boolean; submitted: DailyPulse | null }>;
    expected: number;
    submitted: number;
    missing: number;
  };
  rollup: {
    submitted_days: number;
    merchants_contacted: number | null;
    merchants_signed_up: number | null;
    couriers_contacted: number | null;
    couriers_recruited: number | null;
    engineer_entries: number | null;
  } | null;
  ordersCompleted: number | null;
  dailyEntries: DailyPulse[];
  /** Targets the MD assigned and published to this person for this week. */
  targets: GmPriority[];
}

export async function buildOwnWeeklyView(
  client: SupabaseClient,
  args: { userId: string; pulseRole: PulseRole; city: string | null; weekStart: string },
  now: Date,
): Promise<WeeklyView> {
  const weekEnd = saturdayOf(args.weekStart);
  const today = lagosDateOf(now);

  const [report, pulses, rollupRes, allTargets] = await Promise.all([
    getWeeklyReportForUser(client, args.userId, args.weekStart),
    listOwnPulses(client, args.weekStart, weekEnd),
    client
      .from('eod_pulse_week_rollups')
      .select('submitted_days, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, engineer_entries')
      .eq('week_start_date', args.weekStart)
      .maybeSingle(),
    listMyPublishedPriorities(client, args.userId),
  ]);
  if (rollupRes.error) throw toEodError(rollupRes.error);

  const submittedDates = new Set(pulses.map((p) => p.report_date));
  const lateDates = new Set(pulses.filter((p) => p.submitted_late).map((p) => p.report_date));
  const coverage = computeCoverage(args.weekStart, weekEnd, submittedDates, now, lateDates);
  const byDate = new Map(pulses.map((p) => [p.report_date, p]));

  let ordersCompleted: number | null = null;
  if (args.pulseRole === 'city_admin' && args.city) {
    ordersCompleted = await ordersCompletedForCity(client, args.city, args.weekStart, weekEnd);
  }

  const submitted = report?.status === 'submitted';
  const isCurrentWeek = args.weekStart === mondayOf(today);
  const isSundayReviewDay = isCurrentWeek && today === sundayOf(args.weekStart);

  return {
    weekStart: args.weekStart,
    weekEnd,
    timezone: 'Africa/Lagos',
    dueAt: weeklyDueAt(args.weekStart).toISOString(),
    status: weeklyDisplayStatus(args.weekStart, report?.status ?? null, now),
    review: {
      isSundayReviewDay,
      submitted,
      message: submitted
        ? 'Submitted. You can still edit this report until the week closes.'
        : isCurrentWeek
          ? 'Review your week on Sunday. Daily totals are filled in automatically.'
          : 'This week is closed. Only the MD can change it.',
    },
    report: report ? (await withWeeklyAuditNames(client, [report]))[0] ?? report : null,
    coverage: {
      days: coverage.days.map((d) => ({ date: d.date, status: d.status, late: d.late, submitted: byDate.get(d.date) ?? null })),
      expected: coverage.expected,
      submitted: coverage.submitted,
      missing: coverage.missing,
    },
    rollup: (rollupRes.data as WeeklyView['rollup']) ?? null,
    ordersCompleted,
    dailyEntries: pulses,
    targets: allTargets.filter((t) => t.week_start_date === args.weekStart),
  };
}

export async function withWeeklyAuditNames(
  client: SupabaseClient,
  reports: WeeklyReport[],
): Promise<WeeklyReport[]> {
  if (!reports.length) return reports;
  const names = await resolveUserDisplayNames(
    client,
    reports.map((r) => r.created_by),
  );
  return reports.map((r) => ({
    ...r,
    logged_by_name: loggedByName(r.created_by, r.user_id, names),
  }));
}