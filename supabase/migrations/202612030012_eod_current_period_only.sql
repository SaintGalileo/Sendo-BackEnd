-- EOD Pulse: a roster member records and changes only the current period.
--
-- Daily pulse: only today's pulse (Africa/Lagos). Once the day is over, only the GM can change it.
-- Weekly report: only the current week (Monday to Sunday). Once the week is over, only the GM can change it.
-- The GM (public.is_gm()) may record and correct any date from the launch floor onwards, never a future
-- date, and never a Sunday for a daily pulse. The launch floor (CHECK constraints from 0009 and 0011) stays.
--
-- Replaces the 14-day and 8-week owner windows in 202612030002, 202612030003 and 202612030009.
-- Safe to re-run.

-- ---------------------------------------------------------------------------------------------
-- 1. Daily pulse guard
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

    IF extract(isodow FROM NEW.report_date) = 7 THEN
      RAISE EXCEPTION 'Reporting day must be Monday to Saturday.' USING ERRCODE = '22023';
    END IF;
    IF NEW.report_date < DATE '2026-12-02' THEN
      RAISE EXCEPTION 'Reports can be recorded from 2 December 2026' USING ERRCODE = '22023';
    END IF;
    IF NEW.report_date > today THEN
      RAISE EXCEPTION 'You cannot submit a pulse for a future date.' USING ERRCODE = '22023';
    END IF;
    IF NOT gm AND NEW.report_date < today THEN
      RAISE EXCEPTION 'This day is over. Only the GM can change it.' USING ERRCODE = '22023';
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
  IF NOT gm AND OLD.report_date < today THEN
    RAISE EXCEPTION 'This day is over. Only the GM can change it.' USING ERRCODE = '42501';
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
-- 2. Weekly report guard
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

    IF extract(isodow FROM NEW.week_start_date) <> 1 THEN
      RAISE EXCEPTION 'The reporting week must start on a Monday.' USING ERRCODE = '22023';
    END IF;
    IF NEW.week_start_date + 6 < DATE '2026-12-02' THEN
      RAISE EXCEPTION 'Reports can be recorded from 2 December 2026' USING ERRCODE = '22023';
    END IF;
    IF NEW.week_start_date > this_monday THEN
      RAISE EXCEPTION 'You cannot submit a report for a future week.' USING ERRCODE = '22023';
    END IF;
    IF NOT gm AND NEW.week_start_date < this_monday THEN
      RAISE EXCEPTION 'This week is over. Only the GM can change it.' USING ERRCODE = '22023';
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
  IF NOT gm AND OLD.week_start_date < this_monday THEN
    RAISE EXCEPTION 'This week is over. Only the GM can change it.' USING ERRCODE = '42501';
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
