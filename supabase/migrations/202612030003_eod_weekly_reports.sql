-- EOD Pulse: weekly reports (Sunday submission, reporting week Monday-Saturday, Africa/Lagos).
-- New feature. Safe to run more than once.
--
-- Intent:
--   * Stores WEEKLY-ONLY inputs. Daily totals are never stored here; they are derived from
--     daily_pulses by the eod_pulse_week_rollups view, so edits to a daily entry cannot
--     leave stale totals behind.
--   * One report per user per week (UNIQUE). Missing fields are NULL, never 0.
--   * version is incremented by trigger. The backend uses it as an optimistic-lock token.
--   * Owners may insert and update only their own reports. The GM reads all reports.

CREATE TABLE IF NOT EXISTS public.weekly_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  team_member_id UUID NOT NULL REFERENCES public.team_members(id) ON DELETE RESTRICT,
  pulse_role TEXT NOT NULL CHECK (pulse_role IN ('city_admin', 'engineer')),
  city TEXT CHECK (city IN ('Calabar', 'Uyo')),
  week_start_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted')),
  submitted_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),

  -- City Admin: weekly-only metrics and free-text reflections. NULL means "not entered".
  couriers_verified INTEGER CHECK (couriers_verified BETWEEN 0 AND 100000),
  instagram_post_count INTEGER CHECK (instagram_post_count BETWEEN 0 AND 1000),
  instagram_links TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(instagram_links) <= 50),
  slowed_progress TEXT CHECK (char_length(slowed_progress) <= 4000),
  tried_worked_failed TEXT CHECK (char_length(tried_worked_failed) <= 4000),

  -- Engineer: weekly walkthrough. task_status is an array of { title, status, note }.
  task_status JSONB CHECK (task_status IS NULL OR jsonb_typeof(task_status) = 'array'),
  outstanding_work TEXT CHECK (char_length(outstanding_work) <= 4000),
  blockers TEXT CHECK (char_length(blockers) <= 4000),

  -- Shared.
  next_week_priorities TEXT CHECK (char_length(next_week_priorities) <= 4000),

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,

  CONSTRAINT weekly_reports_user_week_key UNIQUE (user_id, week_start_date),
  CONSTRAINT weekly_reports_monday CHECK (extract(isodow FROM week_start_date) = 1),
  CONSTRAINT weekly_reports_submitted_shape CHECK ((status = 'submitted') = (submitted_at IS NOT NULL)),
  CONSTRAINT weekly_reports_role_shape CHECK (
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
      AND instagram_post_count IS NULL
      AND instagram_links = '{}'
      AND slowed_progress IS NULL
      AND tried_worked_failed IS NULL
      AND task_status IS NOT NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS weekly_reports_week_idx ON public.weekly_reports (week_start_date);
CREATE INDEX IF NOT EXISTS weekly_reports_city_week_idx ON public.weekly_reports (city, week_start_date);
CREATE INDEX IF NOT EXISTS weekly_reports_role_week_idx ON public.weekly_reports (pulse_role, week_start_date);

CREATE OR REPLACE FUNCTION public.weekly_reports_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  tm RECORD;
  today date := public.eod_lagos_today();
  this_monday date := today - (extract(isodow FROM today)::int - 1);
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT t.id, t.pulse_role, t.city
      INTO tm
      FROM public.team_members t
     WHERE t.user_id = NEW.user_id
       AND t.active = true;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Not an active EOD team member' USING ERRCODE = '42501';
    END IF;

    IF NEW.week_start_date > this_monday OR NEW.week_start_date < this_monday - 56 THEN
      RAISE EXCEPTION 'Reporting week is outside the 8-week window' USING ERRCODE = '22023';
    END IF;

    NEW.team_member_id := tm.id;
    NEW.pulse_role := tm.pulse_role;
    NEW.city := tm.city;
    NEW.version := 1;
    NEW.submitted_at := CASE WHEN NEW.status = 'submitted' THEN now() ELSE NULL END;
    NEW.created_by := auth.uid();
    NEW.created_at := now();
    NEW.updated_by := auth.uid();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.week_start_date IS DISTINCT FROM OLD.week_start_date THEN
    RAISE EXCEPTION 'Protected column cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.week_start_date < this_monday - 56 THEN
    RAISE EXCEPTION 'The reporting window for this week is closed' USING ERRCODE = '42501';
  END IF;

  NEW.team_member_id := OLD.team_member_id;
  NEW.pulse_role := OLD.pulse_role;
  NEW.city := OLD.city;
  NEW.created_at := OLD.created_at;
  NEW.created_by := OLD.created_by;
  NEW.version := OLD.version + 1;
  NEW.submitted_at := CASE
    WHEN NEW.status = 'submitted' THEN COALESCE(OLD.submitted_at, now())
    ELSE NULL
  END;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS weekly_reports_guard_trg ON public.weekly_reports;
CREATE TRIGGER weekly_reports_guard_trg
  BEFORE INSERT OR UPDATE ON public.weekly_reports
  FOR EACH ROW EXECUTE FUNCTION public.weekly_reports_guard();

ALTER TABLE public.weekly_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.weekly_reports FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.weekly_reports FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.weekly_reports TO authenticated;
GRANT ALL ON public.weekly_reports TO service_role;

DROP POLICY IF EXISTS weekly_reports_owner_select ON public.weekly_reports;
CREATE POLICY weekly_reports_owner_select
  ON public.weekly_reports FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS weekly_reports_gm_select ON public.weekly_reports;
CREATE POLICY weekly_reports_gm_select
  ON public.weekly_reports FOR SELECT TO authenticated
  USING (public.is_gm());

DROP POLICY IF EXISTS weekly_reports_owner_insert ON public.weekly_reports;
CREATE POLICY weekly_reports_owner_insert
  ON public.weekly_reports FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid() AND public.is_active_team_member());

DROP POLICY IF EXISTS weekly_reports_owner_update ON public.weekly_reports;
CREATE POLICY weekly_reports_owner_update
  ON public.weekly_reports FOR UPDATE TO authenticated
  USING (user_id = auth.uid() AND public.is_active_team_member())
  WITH CHECK (user_id = auth.uid());

-- No DELETE policy and no DELETE grant.
