-- Optional Sunday work notes on weekly reports (both City Admin and Engineer).
-- Not required; used when someone worked on the review day.

ALTER TABLE public.weekly_reports
  ADD COLUMN IF NOT EXISTS sunday_extras TEXT;

ALTER TABLE public.weekly_reports DROP CONSTRAINT IF EXISTS weekly_reports_sunday_extras_length;
ALTER TABLE public.weekly_reports ADD CONSTRAINT weekly_reports_sunday_extras_length CHECK (
  sunday_extras IS NULL OR char_length(sunday_extras) <= 4000
);

-- sunday_extras is allowed for both roles; keep the rest of role_shape unchanged.
ALTER TABLE public.weekly_reports DROP CONSTRAINT IF EXISTS weekly_reports_role_shape;
ALTER TABLE public.weekly_reports ADD CONSTRAINT weekly_reports_role_shape CHECK (
  (
    pulse_role = 'city_admin'
    AND city IS NOT NULL
    AND task_status IS NULL
    AND outstanding_work IS NULL
    AND blockers IS NULL
  )
  OR (
    pulse_role = 'engineer'
    AND city IS NULL
    AND couriers_verified IS NULL
    AND social_media_post_count IS NULL
    AND social_media_links = '{}'
    AND slowed_progress IS NULL
    AND tried_worked_failed IS NULL
    AND what_i_tried IS NULL
    AND what_worked IS NULL
    AND what_did_not_work IS NULL
    AND weekly_issues = '[]'::jsonb
    AND task_status IS NOT NULL
  )
) NOT VALID;
ALTER TABLE public.weekly_reports VALIDATE CONSTRAINT weekly_reports_role_shape;
