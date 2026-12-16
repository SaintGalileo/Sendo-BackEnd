/**
 * GM priorities. The GM creates, edits, reassigns and publishes. A team member reads only their
 * own published priorities and changes only status. The database enforces both sides; this
 * service adds input validation and converts Lagos deadlines to instants.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { PriorityStatus } from '../eod.constants';
import { EodHttpError, toEodError } from '../eod.errors';
import { lagosInstant } from '../lagosTime';

export const PRIORITY_COLUMNS =
  'id, created_by, updated_by, assignee_id, assignee_user_id, title, description, week_start_date, deadline_at, status, miss_reason, priority_rank, is_published, published_at, created_at, updated_at';

export interface GmPriority {
  id: string;
  created_by: string;
  updated_by: string | null;
  assignee_id: string;
  assignee_user_id: string;
  title: string;
  description: string;
  week_start_date: string;
  deadline_at: string;
  status: PriorityStatus;
  /** Required when status is not_achieved. Cleared for every other status. */
  miss_reason: string | null;
  /** Null for a plain target (no order). 1 is the top priority once the targets are put in order. */
  priority_rank: number | null;
  is_published: boolean;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PriorityCreateInput {
  assignee_id: string;
  title: string;
  description: string;
  week_start_date: string;
  deadline_date: string;
  deadline_time: string;
  status: PriorityStatus;
  is_published: boolean;
}

export interface PriorityUpdateInput {
  assignee_id?: string;
  title?: string;
  description?: string;
  week_start_date?: string;
  deadline_date?: string;
  deadline_time?: string;
  status?: PriorityStatus;
  is_published?: boolean;
  priority_rank?: number | null;
}

/** Deadlines are entered as a Lagos date and time. Lagos has no DST, so +01:00 is exact. */
export function deadlineToInstant(date: string, time: string): string {
  return lagosInstant(date, time).toISOString();
}

export async function createPriority(client: SupabaseClient, input: PriorityCreateInput): Promise<GmPriority> {
  const { data, error } = await client
    .from('gm_priorities')
    .insert({
      assignee_id: input.assignee_id,
      title: input.title,
      description: input.description,
      week_start_date: input.week_start_date,
      deadline_at: deadlineToInstant(input.deadline_date, input.deadline_time),
      status: input.status,
      is_published: input.is_published,
    })
    .select(PRIORITY_COLUMNS)
    .single();
  if (error) throw toEodError(error);
  return data as GmPriority;
}

export async function updatePriority(
  client: SupabaseClient,
  id: string,
  input: PriorityUpdateInput,
): Promise<GmPriority> {
  const patch: Record<string, unknown> = {};
  if (input.assignee_id !== undefined) patch.assignee_id = input.assignee_id;
  if (input.title !== undefined) patch.title = input.title;
  if (input.description !== undefined) patch.description = input.description;
  if (input.week_start_date !== undefined) patch.week_start_date = input.week_start_date;
  if (input.status !== undefined) patch.status = input.status;
  if (input.is_published !== undefined) patch.is_published = input.is_published;
  if (input.priority_rank !== undefined) patch.priority_rank = input.priority_rank;
  if (input.deadline_date !== undefined) {
    patch.deadline_at = deadlineToInstant(input.deadline_date, input.deadline_time ?? '17:00');
  }

  const { data, error } = await client
    .from('gm_priorities')
    .update(patch)
    .eq('id', id)
    .select(PRIORITY_COLUMNS)
    .maybeSingle();
  if (error) throw toEodError(error);
  if (!data) throw new EodHttpError(404, 'Priority not found.');
  return data as GmPriority;
}

export interface AssigneeSummary {
  display_name: string;
  pulse_role: string;
  city: string | null;
}

export async function listPrioritiesForGm(
  client: SupabaseClient,
  filters: { assigneeIds?: string[]; weekStarts?: string[] },
): Promise<Array<GmPriority & { assignee: AssigneeSummary | null }>> {
  let query = client
    .from('gm_priorities')
    .select(`${PRIORITY_COLUMNS}, assignee:team_members!gm_priorities_assignee_id_fkey(display_name, pulse_role, city)`)
    .order('priority_rank', { ascending: true, nullsFirst: false })
    .order('deadline_at', { ascending: true });
  if (filters.assigneeIds?.length) query = query.in('assignee_id', filters.assigneeIds);
  if (filters.weekStarts?.length) query = query.in('week_start_date', filters.weekStarts);

  const { data, error } = await query;
  if (error) throw toEodError(error);
  return (data ?? []) as unknown as Array<GmPriority & { assignee: AssigneeSummary | null }>;
}

/** The caller's own published priorities. RLS also limits this, but the filter is explicit. */
export async function listMyPublishedPriorities(client: SupabaseClient, userId: string): Promise<GmPriority[]> {
  const { data, error } = await client
    .from('gm_priorities')
    .select(PRIORITY_COLUMNS)
    .eq('assignee_user_id', userId)
    .eq('is_published', true)
    .order('priority_rank', { ascending: true, nullsFirst: false })
    .order('deadline_at', { ascending: true });
  if (error) throw toEodError(error);
  return (data ?? []) as GmPriority[];
}

/**
 * Puts one person's targets for one week in order, which makes them priorities: the first id becomes
 * priority 1, the next priority 2, and so on. Any other target for that person and week is left
 * unranked, and an empty list clears the order. The GM's client is user-scoped, and the database
 * refuses a rank change from anyone else.
 */
export async function rankPriorities(
  client: SupabaseClient,
  args: { assigneeId: string; weekStart: string; orderedIds: string[] },
): Promise<GmPriority[]> {
  if (new Set(args.orderedIds).size !== args.orderedIds.length) {
    throw new EodHttpError(422, 'Each target can appear only once in the order.');
  }

  const { data: existing, error: listError } = await client
    .from('gm_priorities')
    .select('id')
    .eq('assignee_id', args.assigneeId)
    .eq('week_start_date', args.weekStart);
  if (listError) throw toEodError(listError);
  const known = new Set(((existing ?? []) as Array<{ id: string }>).map((r) => r.id));
  if (args.orderedIds.some((id) => !known.has(id))) {
    throw new EodHttpError(422, 'Every ranked target must belong to this person and week.');
  }

  const ranks = new Map(args.orderedIds.map((id, index) => [id, index + 1]));
  for (const id of known) {
    const { error } = await client
      .from('gm_priorities')
      .update({ priority_rank: ranks.get(id) ?? null })
      .eq('id', id);
    if (error) throw toEodError(error);
  }

  const { data, error } = await client
    .from('gm_priorities')
    .select(PRIORITY_COLUMNS)
    .eq('assignee_id', args.assigneeId)
    .eq('week_start_date', args.weekStart)
    .order('priority_rank', { ascending: true, nullsFirst: false })
    .order('deadline_at', { ascending: true });
  if (error) throw toEodError(error);
  return (data ?? []) as GmPriority[];
}

/** A team member marks progress, done for review, or that they could not achieve the target. */
export async function updateOwnPriorityStatus(
  client: SupabaseClient,
  id: string,
  status: PriorityStatus,
  missReason?: string | null,
): Promise<GmPriority> {
  if (status === 'done') {
    throw new EodHttpError(403, 'Only the GM can confirm a target as done.');
  }
  const patch: { status: PriorityStatus; miss_reason: string | null } = {
    status,
    miss_reason: status === 'not_achieved' ? (missReason ?? '').trim() : null,
  };
  if (status === 'not_achieved' && patch.miss_reason && patch.miss_reason.length < 3) {
    throw new EodHttpError(422, 'Say why this target could not be achieved.');
  }
  const { data, error } = await client
    .from('gm_priorities')
    .update(patch)
    .eq('id', id)
    .select(PRIORITY_COLUMNS)
    .maybeSingle();
  if (error) throw toEodError(error);
  if (!data) throw new EodHttpError(404, 'Priority not found.');
  return data as GmPriority;
}

export interface PriorityEvent {
  id: string;
  priority_id: string;
  actor_user_id: string | null;
  from_status: string | null;
  to_status: string;
  created_at: string;
}

export async function listPriorityEvents(client: SupabaseClient, priorityId: string): Promise<PriorityEvent[]> {
  const { data, error } = await client
    .from('gm_priority_status_events')
    .select('id, priority_id, actor_user_id, from_status, to_status, created_at')
    .eq('priority_id', priorityId)
    .order('created_at', { ascending: true });
  if (error) throw toEodError(error);
  return (data ?? []) as PriorityEvent[];
}

/** GM-only. Status-event audit rows for this target cascade away with it. */
export async function deletePriority(client: SupabaseClient, id: string): Promise<void> {
  const { data, error } = await client.from('gm_priorities').delete().eq('id', id).select('id').maybeSingle();
  if (error) throw toEodError(error);
  if (!data) throw new EodHttpError(404, 'Priority not found.');
}
