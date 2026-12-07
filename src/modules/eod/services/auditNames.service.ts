/**
 * Resolve display names for audit user ids (created_by / updated_by) on EOD rows.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export async function resolveUserDisplayNames(
  client: SupabaseClient,
  userIds: Iterable<string | null | undefined>,
): Promise<Map<string, string>> {
  const ids = [...new Set([...userIds].filter((id): id is string => Boolean(id)))];
  const names = new Map<string, string>();
  if (ids.length === 0) return names;

  const { data, error } = await client
    .from('users')
    .select('id, first_name, last_name, email')
    .in('id', ids);
  if (error || !data) return names;

  for (const row of data as Array<{ id: string; first_name: string | null; last_name: string | null; email: string | null }>) {
    const full = [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
    names.set(row.id, full || row.email?.split('@')[0] || 'GM');
  }
  return names;
}

export function loggedByName(
  createdBy: string | null | undefined,
  ownerUserId: string,
  names: Map<string, string>,
): string | null {
  if (!createdBy || createdBy === ownerUserId) return null;
  return names.get(createdBy) ?? 'GM';
}
