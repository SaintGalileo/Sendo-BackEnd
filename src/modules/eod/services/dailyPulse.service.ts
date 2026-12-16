/**
 * Daily pulses. Every call uses the caller's user-scoped client, so RLS limits the rows.
 * The user id comes from the verified session, never from the request body.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EARLIEST_REPORT_DATE, PulseRole } from '../eod.constants';
import { EodHttpError, toEodError } from '../eod.errors';
import { isReportingDay, lagosDateOf } from '../lagosTime';
import { loggedByName, resolveUserDisplayNames } from './auditNames.service';
import { resolveCouriersByIds, resolveMerchantsByIds } from './eodPickers.service';

export const PULSE_COLUMNS =
  'id, user_id, pulse_role, city, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, merchant_signed_up_ids, courier_recruited_ids, issues_faced, worked_on, challenges, submitted_late, gm_note, created_by, updated_by, created_at, updated_at';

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
  merchant_signed_up_ids?: string[];
  courier_recruited_ids?: string[];
  issues_faced: string | null;
  worked_on: string | null;
  challenges: string | null;
  /** First submitted after the 21:00 marker on the report day. Set by the database. */
  submitted_late: boolean;
  gm_note?: string | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  /** Present when created_by is someone other than the employee (usually the MD). */
  logged_by_name?: string | null;
  /** Resolved store names for merchant_signed_up_ids (never raw UUIDs in the UI). */
  merchant_signed_up_entities?: Array<{ id: string; name: string }>;
  /** Resolved courier names for courier_recruited_ids. */
  courier_recruited_entities?: Array<{ id: string; name: string }>;
}

/**
 * Returns the reason a pulse date cannot be recorded, or null when it can.
 * A roster member records only today's pulse: once the day is over, only the MD can change it.
 * The MD may act on any date from the launch floor onwards, but never on a future date or a Sunday.
 * The database enforces the same rules.
 */
export function pulseDateProblem(reportDate: string, now: Date, options: { gm?: boolean } = {}): string | null {
  const today = lagosDateOf(now);
  if (!isReportingDay(reportDate)) return 'Reporting day must be Monday to Saturday.';
  if (reportDate < EARLIEST_REPORT_DATE) return 'Reports can be recorded from 2 December 2026.';
  if (reportDate > today) return 'You cannot submit a pulse for a future date.';
  if (!options.gm && reportDate < today) return 'This day is over. Only the MD can change it.';
  return null;
}

/** Rejects dates the database would reject, with a clear message and no database round trip. */
export function assertReportingDateAllowed(reportDate: string, now: Date, options: { gm?: boolean } = {}): void {
  const problem = pulseDateProblem(reportDate, now, options);
  if (problem) throw new EodHttpError(422, problem);
}

/** One user's pulse for one date. The explicit user filter matters for the MD, who can read every row. */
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

/** MD / reader: pulses for one user in a date range (RLS still applies). */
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
  merchant_signed_up_ids: string[];
  courier_recruited_ids: string[];
  issues_faced: string;
  /** MD-only; ignored for roster self-saves by the database trigger. */
  gm_note?: string | null;
}

export interface EngineerPulseValues {
  worked_on: string;
  challenges: string;
  /** MD-only; ignored for roster self-saves by the database trigger. */
  gm_note?: string | null;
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

/** Attach logged_by_name and resolved merchant/courier names for display. */
export async function withPulseAuditNames(
  client: SupabaseClient,
  pulses: DailyPulse[],
): Promise<DailyPulse[]> {
  if (!pulses.length) return pulses;
  const names = await resolveUserDisplayNames(
    client,
    pulses.map((p) => p.created_by),
  );
  const merchantIds = pulses.flatMap((p) => p.merchant_signed_up_ids ?? []);
  const courierIds = pulses.flatMap((p) => p.courier_recruited_ids ?? []);
  const [merchants, couriers] = await Promise.all([
    resolveMerchantsByIds(client, merchantIds),
    resolveCouriersByIds(client, courierIds),
  ]);
  const merchantName = new Map(merchants.map((m) => [m.id, m.name]));
  const courierName = new Map(couriers.map((c) => [c.id, c.name]));
  return pulses.map((p) => ({
    ...p,
    logged_by_name: loggedByName(p.created_by, p.user_id, names),
    merchant_signed_up_entities: (p.merchant_signed_up_ids ?? []).map((id) => ({
      id,
      name: merchantName.get(id) ?? 'Unknown store',
    })),
    courier_recruited_entities: (p.courier_recruited_ids ?? []).map((id) => ({
      id,
      name: courierName.get(id) ?? 'Unknown courier',
    })),
  }));
}

export async function withPulseAuditName(
  client: SupabaseClient,
  pulse: DailyPulse | null,
): Promise<DailyPulse | null> {
  if (!pulse) return null;
  const [enriched] = await withPulseAuditNames(client, [pulse]);
  return enriched ?? pulse;
}

/**
 * MD-only note on an existing pulse. Does not create a pulse — the report must already be logged.
 * The database trigger preserves gm_note for the MD and blocks roster members from changing it.
 */
export async function setPulseGmNote(
  client: SupabaseClient,
  args: { userId: string; reportDate: string; gmNote: string | null },
): Promise<DailyPulse> {
  const { data, error } = await client
    .from('daily_pulses')
    .update({ gm_note: args.gmNote })
    .eq('user_id', args.userId)
    .eq('report_date', args.reportDate)
    .select(PULSE_COLUMNS)
    .maybeSingle();
  if (error) throw toEodError(error);
  if (!data) throw new EodHttpError(404, 'No daily pulse is logged for that day yet.');
  return data as DailyPulse;
}
