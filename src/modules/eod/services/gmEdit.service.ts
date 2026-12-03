/**
 * GM edits to a roster member's employee reports. The GM's client is user-scoped, so the database
 * decides what she may write (migration 0009). This module only resolves the roster entry, which
 * decides the form shape (City Admin or Engineer) and the protected attribution.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { PulseRole } from '../eod.constants';
import { toEodError } from '../eod.errors';

export interface RosterMember {
  id: string;
  user_id: string;
  pulse_role: PulseRole;
  city: string | null;
  display_name: string;
  active: boolean;
}

const ROSTER_COLUMNS = 'id, user_id, pulse_role, city, display_name, active';

/** Returns the roster entry for a user, active or not, or null when the user is not on the roster. */
export async function loadRosterMember(client: SupabaseClient, userId: string): Promise<RosterMember | null> {
  const { data, error } = await client
    .from('team_members')
    .select(ROSTER_COLUMNS)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw toEodError(error);
  return (data as RosterMember | null) ?? null;
}
