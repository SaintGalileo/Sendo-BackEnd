-- User-facing role name is MD. Function names stay as they are.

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
      RAISE EXCEPTION 'This day is over. Only the MD can change it.' USING ERRCODE = '22023';
    END IF;

    NEW.team_member_id := tm.id;
    NEW.pulse_role := tm.pulse_role;
    NEW.city := tm.city;
    -- On time through 21:00 Lagos on the report day; later is late. Never set for an MD entry.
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
    RAISE EXCEPTION 'This day is over. Only the MD can change it.' USING ERRCODE = '42501';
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
      RAISE EXCEPTION 'This week is over. Only the MD can change it.' USING ERRCODE = '22023';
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
      RAISE EXCEPTION 'This week is over. Only the MD can change it.' USING ERRCODE = '42501';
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
  -- with the same one-hour marker as the daily pulse. Never set for the MD.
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

CREATE OR REPLACE FUNCTION public.gm_priorities_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  tm RECORD;
  is_gm_caller boolean := public.is_gm();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT is_gm_caller THEN
      RAISE EXCEPTION 'Only the MD can create priorities' USING ERRCODE = '42501';
    END IF;

    SELECT t.user_id INTO tm
      FROM public.team_members t
     WHERE t.id = NEW.assignee_id AND t.active = true;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Assignee is not an active team member' USING ERRCODE = '22023';
    END IF;

    NEW.assignee_user_id := tm.user_id;
    NEW.created_by := auth.uid();
    NEW.created_at := now();
    NEW.updated_by := auth.uid();
    NEW.updated_at := now();
    NEW.published_at := CASE WHEN NEW.is_published THEN now() ELSE NULL END;
    IF NEW.status IS DISTINCT FROM 'not_achieved' THEN
      NEW.miss_reason := NULL;
    END IF;
    RETURN NEW;
  END IF;

  IF is_gm_caller THEN
    IF NEW.assignee_id IS DISTINCT FROM OLD.assignee_id THEN
      SELECT t.user_id INTO tm
        FROM public.team_members t
       WHERE t.id = NEW.assignee_id AND t.active = true;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Assignee is not an active team member' USING ERRCODE = '22023';
      END IF;
      NEW.assignee_user_id := tm.user_id;
    ELSE
      NEW.assignee_user_id := OLD.assignee_user_id;
    END IF;

    IF NEW.is_published AND NOT OLD.is_published THEN
      NEW.published_at := now();
    ELSIF NOT NEW.is_published THEN
      NEW.published_at := NULL;
    ELSE
      NEW.published_at := OLD.published_at;
    END IF;
  ELSE
    IF OLD.assignee_user_id IS DISTINCT FROM auth.uid() OR NOT OLD.is_published THEN
      RAISE EXCEPTION 'Priority is not assigned to you' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'done' THEN
      RAISE EXCEPTION 'Only the MD can confirm a target as done' USING ERRCODE = '42501';
    END IF;
    IF NEW.assignee_id IS DISTINCT FROM OLD.assignee_id
      OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id
      OR NEW.title IS DISTINCT FROM OLD.title
      OR NEW.description IS DISTINCT FROM OLD.description
      OR NEW.week_start_date IS DISTINCT FROM OLD.week_start_date
      OR NEW.deadline_at IS DISTINCT FROM OLD.deadline_at
      OR NEW.priority_rank IS DISTINCT FROM OLD.priority_rank
      OR NEW.is_published IS DISTINCT FROM OLD.is_published
      OR NEW.published_at IS DISTINCT FROM OLD.published_at
      OR NEW.created_by IS DISTINCT FROM OLD.created_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'Team members may only update the status of their priority' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM 'not_achieved' THEN
    NEW.miss_reason := NULL;
  ELSIF char_length(trim(coalesce(NEW.miss_reason, ''))) < 3 THEN
    RAISE EXCEPTION 'Say why this target could not be achieved' USING ERRCODE = '22023';
  END IF;

  NEW.created_by := OLD.created_by;
  NEW.created_at := OLD.created_at;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
