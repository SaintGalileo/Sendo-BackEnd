/**
 * Daily pulses. Every call uses the caller's user-scoped client, so RLS limits the rows.
 * The user id comes from the verified session, never from the request body.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EARLIEST_REPORT_DATE, PulseRole } from '../eod.constants';
import { EodHttpError, toEodError } from '../eod.errors';
import { isReportingDay, lagosDateOf } from '../lagosTime';

export const PULSE_COLUMNS =
  'id, user_id, pulse_role, city, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced, worked_on, challenges, submitted_late, created_at, updated_at';

export interface DailyPulse {
  id: string;
  user_id: string;
  pulse_role: PulseRole;
  city: string | null;
  report_date: string;
  merchants_contacted: number | null;
  merchants_signed_up: number | null;
  couriers_contacted: number | null;
  couriers_recruited: number | null;
  issues_faced: string | null;
  worked_on: string | null;
  challenges: string | null;
  /** First submitted after the 21:00 marker on the report day. Set by the database. */
  submitted_late: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Returns the reason a pulse date cannot be recorded, or null when it can.
 * A roster member records only today's pulse: once the day is over, only the GM can change it.
 * The GM may act on any date from the launch floor onwards, but never on a future date or a Sunday.
 * The database enforces the same rules.
 */
export function pulseDateProblem(reportDate: string, now: Date, options: { gm?: boolean } = {}): string | null {
  const today = lagosDateOf(now);
  if (!isReportingDay(reportDate)) return 'Reporting day must be Monday to Saturday.';
  if (reportDate < EARLIEST_REPORT_DATE) return 'Reports can be recorded from 2 December 2026.';
  if (reportDate > today) return 'You cannot submit a pulse for a future date.';
  if (!options.gm && reportDate < today) return 'This day is over. Only the GM can change it.';
  return null;
}

/** Rejects dates the database would reject, with a clear message and no database round trip. */
export function assertReportingDateAllowed(reportDate: string, now: Date, options: { gm?: boolean } = {}): void {
  const problem = pulseDateProblem(reportDate, now, options);
  if (problem) throw new EodHttpError(422, problem);
}

/** One user's pulse for one date. The explicit user filter matters for the GM, who can read every row. */
export async function getPulseForUser(
  client: SupabaseClient,
  userId: string,
  reportDate: string,
): Promise<DailyPulse | null> {
  const { data, error } = await client
    .from('daily_pulses')
    .select(PULSE_COLUMNS)
    .eq('user_id', userId)
    .eq('report_date', reportDate)
    .maybeSingle();
  if (error) throw toEodError(error);
  return (data as DailyPulse | null) ?? null;
}

export async function listOwnPulses(client: SupabaseClient, from: string, to: string): Promise<DailyPulse[]> {
  const { data, error } = await client
    .from('daily_pulses')
    .select(PULSE_COLUMNS)
    .gte('report_date', from)
    .lte('report_date', to)
    .order('report_date', { ascending: true });
  if (error) throw toEodError(error);
  return (data ?? []) as DailyPulse[];
}

/** GM / reader: pulses for one user in a date range (RLS still applies). */
export async function listPulsesForUser(
  client: SupabaseClient,
  userId: string,
  from: string,
  to: string,
): Promise<DailyPulse[]> {
  const { data, error } = await client
    .from('daily_pulses')
    .select(PULSE_COLUMNS)
    .eq('user_id', userId)
    .gte('report_date', from)
    .lte('report_date', to)
    .order('report_date', { ascending: true });
  if (error) throw toEodError(error);
  return (data ?? []) as DailyPulse[];
}

export interface CityAdminPulseValues {
  merchants_contacted: number;
  merchants_signed_up: number;
  couriers_contacted: number;
  couriers_recruited: number;
  issues_faced: string;
}

export interface EngineerPulseValues {
  worked_on: string;
  challenges: string;
}

/**
 * Creates or updates the caller's pulse for one date. The unique (user_id, report_date) key makes
 * this an atomic insert-or-update, so a double submit cannot create a second row. Role and city
 * are filled by the database trigger from the roster.
 */
export async function upsertOwnPulse(
  client: SupabaseClient,
  args: {
    userId: string;
    reportDate: string;
    values: CityAdminPulseValues | EngineerPulseValues;
  },
): Promise<DailyPulse> {
  const payload = { user_id: args.userId, report_date: args.reportDate, ...args.values };
  const { data, error } = await client
    .from('daily_pulses')
    .upsert(payload, { onConflict: 'user_id,report_date' })
    .select(PULSE_COLUMNS)
    .single();
  if (error) throw toEodError(error);
  return data as DailyPulse;
}
