/**
 * Append-only audit log for MD backfills and edits of employee reports.
 * Assignees never see these rows; EOD readers (MD, CEO, CTO, Engineer) can.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { toEodError } from '../eod.errors';
import { ensureAuthUsersForEditAudit } from './authUserMirror.service';
import { resolveUserDisplayNames } from './auditNames.service';

export type ReportEditKind = 'daily_pulse' | 'weekly_report';
export type ReportEditAction = 'create' | 'update';

export interface ReportEditEvent {
  id: string;
  kind: ReportEditKind;
  subject_user_id: string;
  report_key: string;
  action: ReportEditAction;
  reason: string;
  actor_user_id: string;
  created_at: string;
  actor_name?: string | null;
}

const COLUMNS = 'id, kind, subject_user_id, report_key, action, reason, actor_user_id, created_at';

export async function logReportEdit(
  client: SupabaseClient,
  args: {
    kind: ReportEditKind;
    subjectUserId: string;
    reportKey: string;
    action: ReportEditAction;
    reason: string;
    actorUserId: string;
  },
): Promise<ReportEditEvent> {
  // eod_report_edit_events historically FKed to auth.users; admin JWTs use public.users ids.
  await ensureAuthUsersForEditAudit([args.subjectUserId, args.actorUserId]);

  const { data, error } = await client
    .from('eod_report_edit_events')
    .insert({
      kind: args.kind,
      subject_user_id: args.subjectUserId,
      report_key: args.reportKey,
      action: args.action,
      reason: args.reason.trim(),
      actor_user_id: args.actorUserId,
    })
    .select(COLUMNS)
    .single();
  if (error) throw toEodError(error);
  return data as ReportEditEvent;
}

export async function listReportEdits(
  client: SupabaseClient,
  args: { kind: ReportEditKind; subjectUserId: string; reportKey: string },
): Promise<ReportEditEvent[]> {
  const { data, error } = await client
    .from('eod_report_edit_events')
    .select(COLUMNS)
    .eq('kind', args.kind)
    .eq('subject_user_id', args.subjectUserId)
    .eq('report_key', args.reportKey)
    .order('created_at', { ascending: false });
  if (error) throw toEodError(error);
  const rows = (data ?? []) as ReportEditEvent[];
  if (!rows.length) return rows;
  const names = await resolveUserDisplayNames(
    client,
    rows.map((r) => r.actor_user_id),
  );
  return rows.map((r) => ({
    ...r,
    actor_name: names.get(r.actor_user_id) ?? null,
  }));
}
