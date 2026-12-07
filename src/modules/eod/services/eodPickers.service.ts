/**
 * Scoped pickers for verified merchants and couriers used on City Admin daily pulses.
 * Only accounts whose `created_at` falls on the pulse's Lagos calendar day are offered,
 * so older sign-ups cannot be counted as that day's recruits.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { EodHttpError, toEodError } from '../eod.errors';
import { lagosRangeToUtc } from '../lagosTime';

export interface PickerMerchant {
  id: string;
  name: string;
  city: string | null;
  verified_at: string | null;
  created_at?: string | null;
}

export interface PickerCourier {
  id: string;
  name: string;
  verified_at: string | null;
  created_at?: string | null;
}

export async function listVerifiedMerchantsForPicker(
  client: SupabaseClient,
  args: { createdOn: string; city?: string | null; search?: string; limit?: number },
): Promise<PickerMerchant[]> {
  const limit = Math.min(Math.max(args.limit ?? 100, 1), 200);
  const { start, endExclusive } = lagosRangeToUtc(args.createdOn, args.createdOn);
  let query = client
    .from('merchants')
    .select('id, name, city, verified_at, created_at, status')
    .eq('status', 'verified')
    .not('verified_at', 'is', null)
    .gte('created_at', start)
    .lt('created_at', endExclusive)
    .order('name', { ascending: true })
    .limit(limit);
  if (args.city) query = query.ilike('city', args.city);
  if (args.search?.trim()) query = query.ilike('name', `%${args.search.trim()}%`);
  const { data, error } = await query;
  if (error) throw toEodError(error);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    name: (row.name as string) || 'Untitled store',
    city: (row.city as string | null) ?? null,
    verified_at: (row.verified_at as string | null) ?? null,
    created_at: (row.created_at as string | null) ?? null,
  }));
}

export async function listVerifiedCouriersForPicker(
  client: SupabaseClient,
  args: { createdOn: string; search?: string; limit?: number },
): Promise<PickerCourier[]> {
  const limit = Math.min(Math.max(args.limit ?? 100, 1), 200);
  const { start, endExclusive } = lagosRangeToUtc(args.createdOn, args.createdOn);
  let query = client
    .from('couriers')
    .select('id, name, verified_at, created_at, verification_status')
    .eq('verification_status', 'verified')
    .not('verified_at', 'is', null)
    .gte('created_at', start)
    .lt('created_at', endExclusive)
    .order('name', { ascending: true })
    .limit(limit);
  if (args.search?.trim()) query = query.ilike('name', `%${args.search.trim()}%`);
  const { data, error } = await query;
  if (error) throw toEodError(error);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    name: (row.name as string) || 'Untitled courier',
    verified_at: (row.verified_at as string | null) ?? null,
    created_at: (row.created_at as string | null) ?? null,
  }));
}

/** Resolve store/courier names for already-saved IDs (no verified filter — for display). */
export async function resolveMerchantsByIds(
  client: SupabaseClient,
  ids: string[],
): Promise<PickerMerchant[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return [];
  const { data, error } = await client
    .from('merchants')
    .select('id, name, city, verified_at')
    .in('id', unique);
  if (error) throw toEodError(error);
  const byId = new Map(
    (data ?? []).map((row) => [
      row.id as string,
      {
        id: row.id as string,
        name: (row.name as string) || 'Untitled store',
        city: (row.city as string | null) ?? null,
        verified_at: (row.verified_at as string | null) ?? null,
      } satisfies PickerMerchant,
    ]),
  );
  return unique.map((id) => byId.get(id) ?? { id, name: 'Unknown store', city: null, verified_at: null });
}

export async function resolveCouriersByIds(
  client: SupabaseClient,
  ids: string[],
): Promise<PickerCourier[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return [];
  const { data, error } = await client
    .from('couriers')
    .select('id, name, verified_at')
    .in('id', unique);
  if (error) throw toEodError(error);
  const byId = new Map(
    (data ?? []).map((row) => [
      row.id as string,
      {
        id: row.id as string,
        name: (row.name as string) || 'Untitled courier',
        verified_at: (row.verified_at as string | null) ?? null,
      } satisfies PickerCourier,
    ]),
  );
  return unique.map((id) => byId.get(id) ?? { id, name: 'Unknown courier', verified_at: null });
}

function parseIdsQuery(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

export { parseIdsQuery };

/** Ensure every id exists, is verified, and was created on the pulse's Lagos day. */
export async function assertVerifiedSignupIds(
  client: SupabaseClient,
  args: { merchantIds: string[]; courierIds: string[]; createdOn: string; city?: string | null },
): Promise<void> {
  const merchantIds = [...new Set(args.merchantIds)];
  const courierIds = [...new Set(args.courierIds)];
  const { start, endExclusive } = lagosRangeToUtc(args.createdOn, args.createdOn);

  if (merchantIds.length) {
    let query = client
      .from('merchants')
      .select('id')
      .in('id', merchantIds)
      .eq('status', 'verified')
      .not('verified_at', 'is', null)
      .gte('created_at', start)
      .lt('created_at', endExclusive);
    if (args.city) query = query.ilike('city', args.city);
    const { data, error } = await query;
    if (error) throw toEodError(error);
    if ((data ?? []).length !== merchantIds.length) {
      throw new EodHttpError(
        422,
        'Pick merchants that created their account on this reporting day and are verified in this city.',
      );
    }
  }

  if (courierIds.length) {
    const { data, error } = await client
      .from('couriers')
      .select('id')
      .in('id', courierIds)
      .eq('verification_status', 'verified')
      .not('verified_at', 'is', null)
      .gte('created_at', start)
      .lt('created_at', endExclusive);
    if (error) throw toEodError(error);
    if ((data ?? []).length !== courierIds.length) {
      throw new EodHttpError(
        422,
        'Pick couriers that created their account on this reporting day and are verified.',
      );
    }
  }
}
