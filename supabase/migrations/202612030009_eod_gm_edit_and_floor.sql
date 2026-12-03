-- EOD Pulse: GM can edit employee reports, and no report may be dated before the launch floor.
--
-- 1. Floor: no daily pulse before 2 December 2026, no weekly report before the week of
--    7 December 2026 (the first Monday on or after 2 December; weekly reports are keyed by Monday).
-- 2. GM edit: the Emperor (public.is_gm()) may insert and update daily pulses and weekly reports
--    for any roster member. The owner window (14 days / 8 weeks) still applies to everyone else.
--    Protected columns (user_id, report_date, week_start_date) remain immutable for everyone.
--
-- Safe to re-run: constraints and policies are dropped before they are created.

-- ---------------------------------------------------------------------------------------------
-- 1. Floors
-- ---------------------------------------------------------------------------------------------

ALTER TABLE public.daily_pulses DROP CONSTRAINT IF EXISTS daily_pulses_report_floor;
ALTER TABLE public.daily_pulses
  ADD CONSTRAINT daily_pulses_report_floor CHECK (report_date >= DATE '2026-12-02');

ALTER TABLE public.weekly_reports DROP CONSTRAINT IF EXISTS weekly_reports_week_floor;
ALTER TABLE public.weekly_reports
  ADD CONSTRAINT weekly_reports_week_floor CHECK (week_start_date >= DATE '2026-12-07');

-- ---------------------------------------------------------------------------------------------
-- 2. Daily pulse guard: floor for everyone, window bypass for the GM
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.daily_pulses_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  tm RECORD;
  today date := public.eod_lagos_today();
  gm boolean := public.is_gm();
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

    IF NEW.report_date < DATE '2026-12-02' THEN
      RAISE EXCEPTION 'Pulses can be recorded from 2 December 2026' USING ERRCODE = '22023';
    END IF;
    IF NEW.report_date > today OR (NOT gm AND NEW.report_date < today - 14) THEN
      RAISE EXCEPTION 'Pulse date is outside the 14-day window' USING ERRCODE = '22023';
    END IF;

    NEW.team_member_id := tm.id;
    NEW.pulse_role := tm.pulse_role;
    NEW.city := tm.city;
    NEW.created_by := auth.uid();
    NEW.created_at := now();
    NEW.updated_by := auth.uid();
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.report_date IS DISTINCT FROM OLD.report_date THEN
    RAISE EXCEPTION 'Protected column cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF NOT gm AND OLD.report_date < today - 14 THEN
    RAISE EXCEPTION 'The reporting window for this date is closed' USING ERRCODE = '42501';
  END IF;

  NEW.team_member_id := OLD.team_member_id;
  NEW.pulse_role := OLD.pulse_role;
  NEW.city := OLD.city;
  NEW.created_at := OLD.created_at;
  NEW.created_by := OLD.created_by;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------------------------
-- 3. Weekly report guard: floor for everyone, window bypass for the GM
-- ---------------------------------------------------------------------------------------------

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
  gm boolean := public.is_gm();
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

    IF NEW.week_start_date < DATE '2026-12-07' THEN
      RAISE EXCEPTION 'Weekly reports can be recorded from the week of 7 December 2026' USING ERRCODE = '22023';
    END IF;
    IF NEW.week_start_date > this_monday OR (NOT gm AND NEW.week_start_date < this_monday - 56) THEN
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
  IF NOT gm AND OLD.week_start_date < this_monday - 56 THEN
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

-- ---------------------------------------------------------------------------------------------
-- 4. GM write policies (the GM can act on any roster member's report)
-- ---------------------------------------------------------------------------------------------

DROP POLICY IF EXISTS daily_pulses_gm_insert ON public.daily_pulses;
CREATE POLICY daily_pulses_gm_insert ON public.daily_pulses
  FOR INSERT TO authenticated
  WITH CHECK (public.is_gm());

DROP POLICY IF EXISTS daily_pulses_gm_update ON public.daily_pulses;
CREATE POLICY daily_pulses_gm_update ON public.daily_pulses
  FOR UPDATE TO authenticated
  USING (public.is_gm())
  WITH CHECK (public.is_gm());

DROP POLICY IF EXISTS weekly_reports_gm_insert ON public.weekly_reports;
CREATE POLICY weekly_reports_gm_insert ON public.weekly_reports
  FOR INSERT TO authenticated
  WITH CHECK (public.is_gm());

DROP POLICY IF EXISTS weekly_reports_gm_update ON public.weekly_reports;
CREATE POLICY weekly_reports_gm_update ON public.weekly_reports
  FOR UPDATE TO authenticated
  USING (public.is_gm())
  WITH CHECK (public.is_gm());
