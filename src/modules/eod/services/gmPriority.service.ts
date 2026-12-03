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
  'id, created_by, updated_by, assignee_id, assignee_user_id, title, description, week_start_date, deadline_at, status, is_published, published_at, created_at, updated_at';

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
    .order('deadline_at', { ascending: true });
  if (error) throw toEodError(error);
  return (data ?? []) as GmPriority[];
}

/** A team member changes only status. The database refuses any other column. */
export async function updateOwnPriorityStatus(
  client: SupabaseClient,
  id: string,
  status: PriorityStatus,
): Promise<GmPriority> {
  const { data, error } = await client
    .from('gm_priorities')
    .update({ status })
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
