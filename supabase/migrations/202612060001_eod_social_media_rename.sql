-- Rename City Admin weekly Instagram metrics to Social Media (label + column rename).
-- Engineer role_shape must reference the new column names.

ALTER TABLE public.weekly_reports
  RENAME COLUMN instagram_post_count TO social_media_post_count;

ALTER TABLE public.weekly_reports
  RENAME COLUMN instagram_links TO social_media_links;

-- Recreate role_shape with renamed columns (engineer rows leave social media fields empty).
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
