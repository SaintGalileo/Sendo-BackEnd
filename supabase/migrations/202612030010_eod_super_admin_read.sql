-- EOD Pulse: every super admin has full read access; writes stay with the GM.
--
-- Super admins are the GM (Emperor), the Engineer, the CEO and the CTO. Read access is granted by
-- public.is_eod_reader() (admin + super_admin). Write access is still public.is_gm() (the Emperor
-- only), and owners still see and edit only their own pulses and reports.
--
-- Safe to re-run.

-- ---------------------------------------------------------------------------------------------
-- 1. Reader helper
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_eod_reader()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.id = auth.uid()
      AND u.is_admin = true
      AND u.is_super_admin = true
  );
$$;

REVOKE ALL ON FUNCTION public.is_eod_reader() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_eod_reader() TO authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- 2. Read policies (permissive, so they add to the owner and GM policies)
-- ---------------------------------------------------------------------------------------------

DROP POLICY IF EXISTS team_members_reader_select ON public.team_members;
CREATE POLICY team_members_reader_select ON public.team_members
  FOR SELECT TO authenticated
  USING (public.is_eod_reader());

DROP POLICY IF EXISTS daily_pulses_reader_select ON public.daily_pulses;
CREATE POLICY daily_pulses_reader_select ON public.daily_pulses
  FOR SELECT TO authenticated
  USING (public.is_eod_reader());

DROP POLICY IF EXISTS weekly_reports_reader_select ON public.weekly_reports;
CREATE POLICY weekly_reports_reader_select ON public.weekly_reports
  FOR SELECT TO authenticated
  USING (public.is_eod_reader());

DROP POLICY IF EXISTS gm_priorities_reader_select ON public.gm_priorities;
CREATE POLICY gm_priorities_reader_select ON public.gm_priorities
  FOR SELECT TO authenticated
  USING (public.is_eod_reader());

DROP POLICY IF EXISTS gm_priority_events_reader_select ON public.gm_priority_status_events;
CREATE POLICY gm_priority_events_reader_select ON public.gm_priority_status_events
  FOR SELECT TO authenticated
  USING (public.is_eod_reader());

-- ---------------------------------------------------------------------------------------------
-- 3. Orders completed: readers may read any city. Writes do not apply to this function.
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.eod_orders_completed(
  p_city text,
  p_from date,
  p_to date
)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
  IF p_city NOT IN ('Calabar', 'Uyo') THEN
    RAISE EXCEPTION 'Unknown city' USING ERRCODE = '22023';
  END IF;
  -- Super admins read every city. A City Admin reads only their own city.
  -- Fail closed: the NULL-safe conditions keep a missing team city from passing.
  IF NOT public.is_eod_reader()
     AND (public.current_team_city() IS NULL OR public.current_team_city() <> p_city) THEN
    RAISE EXCEPTION 'Not allowed to read orders for this city' USING ERRCODE = '42501';
  END IF;

  RETURN (
    SELECT count(*)::int
    FROM public.orders o
    JOIN public.merchants m ON m.id = o.merchant_id
    WHERE lower(btrim(m.city)) = lower(p_city)
      AND o.status::text = 'delivered'
      AND (o.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN p_from AND p_to
  );
END;
$$;

REVOKE ALL ON FUNCTION public.eod_orders_completed(text, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.eod_orders_completed(text, date, date) TO authenticated, service_role;
