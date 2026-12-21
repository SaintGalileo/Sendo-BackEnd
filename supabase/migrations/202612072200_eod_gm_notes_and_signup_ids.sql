-- GM-only notes on pulses/weeklies, plus merchant/courier signup ID arrays on daily pulses.
-- Extends the guards from 0013 without changing their existing rules.

ALTER TABLE public.daily_pulses
  ADD COLUMN IF NOT EXISTS gm_note TEXT,
  ADD COLUMN IF NOT EXISTS merchant_signed_up_ids UUID[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS courier_recruited_ids UUID[] NOT NULL DEFAULT '{}'::uuid[];

ALTER TABLE public.daily_pulses DROP CONSTRAINT IF EXISTS daily_pulses_gm_note_len;
ALTER TABLE public.daily_pulses
  ADD CONSTRAINT daily_pulses_gm_note_len CHECK (gm_note IS NULL OR char_length(gm_note) <= 2000);

ALTER TABLE public.weekly_reports
  ADD COLUMN IF NOT EXISTS gm_note TEXT;

ALTER TABLE public.weekly_reports DROP CONSTRAINT IF EXISTS weekly_reports_gm_note_len;
ALTER TABLE public.weekly_reports
  ADD CONSTRAINT weekly_reports_gm_note_len CHECK (gm_note IS NULL OR char_length(gm_note) <= 2000);

-- When IDs are present, the integer counts must match. Empty arrays keep legacy count-only rows valid.
ALTER TABLE public.daily_pulses DROP CONSTRAINT IF EXISTS daily_pulses_merchant_signup_ids_match;
ALTER TABLE public.daily_pulses
  ADD CONSTRAINT daily_pulses_merchant_signup_ids_match CHECK (
    cardinality(merchant_signed_up_ids) = 0
    OR merchants_signed_up = cardinality(merchant_signed_up_ids)
  );

ALTER TABLE public.daily_pulses DROP CONSTRAINT IF EXISTS daily_pulses_courier_recruited_ids_match;
ALTER TABLE public.daily_pulses
  ADD CONSTRAINT daily_pulses_courier_recruited_ids_match CHECK (
    cardinality(courier_recruited_ids) = 0
    OR couriers_recruited = cardinality(courier_recruited_ids)
  );

ALTER TABLE public.daily_pulses DROP CONSTRAINT IF EXISTS daily_pulses_engineer_signup_ids_empty;
ALTER TABLE public.daily_pulses
  ADD CONSTRAINT daily_pulses_engineer_signup_ids_empty CHECK (
    pulse_role <> 'engineer'
    OR (
      cardinality(merchant_signed_up_ids) = 0
      AND cardinality(courier_recruited_ids) = 0
    )
  );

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
    -- On time through 21:00 Lagos on the report day; later is late. Never set for a GM entry.
    NEW.submitted_late := (NOT gm) AND public.eod_lagos_now() > (NEW.report_date + TIME '21:00');
    NEW.created_by := auth.uid();
    NEW.created_at := now();
    NEW.updated_by := auth.uid();
    NEW.updated_at := now();
    IF NOT gm THEN
      NEW.gm_note := NULL;
    END IF;
    IF NEW.pulse_role = 'city_admin' THEN
      IF cardinality(COALESCE(NEW.merchant_signed_up_ids, '{}'::uuid[])) > 0 THEN
        NEW.merchants_signed_up := cardinality(NEW.merchant_signed_up_ids);
      END IF;
      IF cardinality(COALESCE(NEW.courier_recruited_ids, '{}'::uuid[])) > 0 THEN
        NEW.couriers_recruited := cardinality(NEW.courier_recruited_ids);
      END IF;
    ELSE
      NEW.merchant_signed_up_ids := '{}'::uuid[];
      NEW.courier_recruited_ids := '{}'::uuid[];
    END IF;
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
  NEW.submitted_late := OLD.submitted_late;
  NEW.created_at := OLD.created_at;
  NEW.created_by := OLD.created_by;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  IF NOT gm THEN
    NEW.gm_note := OLD.gm_note;
  END IF;
  IF NEW.pulse_role = 'city_admin' THEN
    IF cardinality(COALESCE(NEW.merchant_signed_up_ids, '{}'::uuid[])) > 0 THEN
      NEW.merchants_signed_up := cardinality(NEW.merchant_signed_up_ids);
    END IF;
    IF cardinality(COALESCE(NEW.courier_recruited_ids, '{}'::uuid[])) > 0 THEN
      NEW.couriers_recruited := cardinality(NEW.courier_recruited_ids);
    END IF;
  ELSE
    NEW.merchant_signed_up_ids := '{}'::uuid[];
    NEW.courier_recruited_ids := '{}'::uuid[];
  END IF;
  RETURN NEW;
END;
$$;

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
  task jsonb;
  first_submission boolean := false;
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
    first_submission := NEW.status = 'submitted';
    NEW.created_by := auth.uid();
    NEW.created_at := now();
    NEW.updated_by := auth.uid();
    NEW.updated_at := now();
    IF NOT gm THEN
      NEW.gm_note := NULL;
    END IF;
  ELSE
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
    first_submission := NEW.status = 'submitted' AND OLD.submitted_at IS NULL;
    NEW.updated_by := auth.uid();
    NEW.updated_at := now();
    IF NOT gm THEN
      NEW.gm_note := OLD.gm_note;
    END IF;
  END IF;

  -- Late label: set once, when the report is first submitted. The report is due Sunday 20:00 Lagos
  -- with the same one-hour marker as the daily pulse. Never set for the GM.
  IF first_submission THEN
    NEW.submitted_late := (NOT gm) AND public.eod_lagos_now() > (NEW.week_start_date + 6 + TIME '21:00');
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.submitted_late := OLD.submitted_late;
  ELSE
    NEW.submitted_late := false;
  END IF;

  -- Engineer tasks: done, in progress or blocked. A blocked task needs a one-line reason.
  IF NEW.task_status IS NOT NULL THEN
    FOR task IN SELECT * FROM jsonb_array_elements(NEW.task_status) LOOP
      IF jsonb_typeof(task) <> 'object' OR coalesce(task ->> 'status', '') NOT IN ('done', 'in_progress', 'blocked') THEN
        RAISE EXCEPTION 'Each task must be done, in progress or blocked.' USING ERRCODE = '22023';
      END IF;
      IF task ->> 'status' = 'blocked' AND btrim(coalesce(task ->> 'note', '')) = '' THEN
        RAISE EXCEPTION 'A blocked task needs a one-line reason.' USING ERRCODE = '22023';
      END IF;
    END LOOP;
  END IF;

  RETURN NEW;
END;
$$;
