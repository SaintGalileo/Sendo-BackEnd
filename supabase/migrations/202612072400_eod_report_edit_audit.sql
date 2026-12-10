-- Append-only audit trail for GM backfills and edits of employee reports.
-- Every GM save of a daily pulse or weekly report must leave a reason here.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS public.eod_report_edit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('daily_pulse', 'weekly_report')),
  -- public.users: admin JWTs use these ids (not always the same as auth.users).
  subject_user_id uuid NOT NULL REFERENCES public.users (id),
  -- report_date for daily_pulse; week_start_date (Monday) for weekly_report.
  report_key date NOT NULL,
  action text NOT NULL CHECK (action IN ('create', 'update')),
  reason text NOT NULL,
  actor_user_id uuid NOT NULL REFERENCES public.users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT eod_report_edit_events_reason_len CHECK (char_length(reason) BETWEEN 1 AND 2000)
);

CREATE INDEX IF NOT EXISTS eod_report_edit_events_subject_key_idx
  ON public.eod_report_edit_events (subject_user_id, kind, report_key, created_at DESC);

CREATE INDEX IF NOT EXISTS eod_report_edit_events_actor_idx
  ON public.eod_report_edit_events (actor_user_id, created_at DESC);

ALTER TABLE public.eod_report_edit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.eod_report_edit_events FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.eod_report_edit_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.eod_report_edit_events TO authenticated;
GRANT ALL ON public.eod_report_edit_events TO service_role;

DROP POLICY IF EXISTS eod_report_edit_events_reader_select ON public.eod_report_edit_events;
CREATE POLICY eod_report_edit_events_reader_select
  ON public.eod_report_edit_events FOR SELECT TO authenticated
  USING (public.is_eod_reader());

DROP POLICY IF EXISTS eod_report_edit_events_gm_insert ON public.eod_report_edit_events;
CREATE POLICY eod_report_edit_events_gm_insert
  ON public.eod_report_edit_events FOR INSERT TO authenticated
  WITH CHECK (public.is_gm() AND actor_user_id = auth.uid());

-- No UPDATE or DELETE policies: the trail is append-only.
