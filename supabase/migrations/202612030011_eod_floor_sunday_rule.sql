-- EOD Pulse: one launch-floor rule. No report may be dated before 2 December 2026.
--
-- Daily pulses are dated by their reporting day (already enforced by 202612030009).
-- Weekly reports are due on their Sunday, so the rule for a weekly report is that its Sunday is on or
-- after 2 December 2026. The first weekly report allowed is therefore the week of 30 November 2026
-- (Sunday 6 December). This replaces the 7 December weekly floor from 202612030009.
--
-- Safe to re-run.

ALTER TABLE public.weekly_reports DROP CONSTRAINT IF EXISTS weekly_reports_week_floor;
ALTER TABLE public.weekly_reports
  ADD CONSTRAINT weekly_reports_week_floor CHECK (week_start_date + 6 >= DATE '2026-12-02');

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

    IF NEW.week_start_date + 6 < DATE '2026-12-02' THEN
      RAISE EXCEPTION 'Reports can be recorded from 2 December 2026' USING ERRCODE = '22023';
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
