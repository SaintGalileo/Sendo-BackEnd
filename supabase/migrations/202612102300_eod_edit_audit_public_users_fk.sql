-- GM edit audit was created against auth.users, but admin sessions use public.users ids
-- (often different from auth.users). Point the FKs at public.users so GM edits of roster
-- members like Blessing can write the required edit reason.
-- Safe to run more than once.

ALTER TABLE public.eod_report_edit_events
  DROP CONSTRAINT IF EXISTS eod_report_edit_events_subject_user_id_fkey;

ALTER TABLE public.eod_report_edit_events
  DROP CONSTRAINT IF EXISTS eod_report_edit_events_actor_user_id_fkey;

ALTER TABLE public.eod_report_edit_events
  ADD CONSTRAINT eod_report_edit_events_subject_user_id_fkey
  FOREIGN KEY (subject_user_id) REFERENCES public.users (id);

ALTER TABLE public.eod_report_edit_events
  ADD CONSTRAINT eod_report_edit_events_actor_user_id_fkey
  FOREIGN KEY (actor_user_id) REFERENCES public.users (id);
