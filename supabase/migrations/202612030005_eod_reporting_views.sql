-- EOD Pulse: reporting views and the order-completion helper.
-- New feature. Safe to run more than once.
--
-- Intent:
--   * eod_pulse_week_rollups is calculated from daily_pulses. It is a view, not a stored
--     copy, and runs with security_invoker so each caller's RLS applies.
--   * eod_orders_completed reads the existing orders table. Orders have their own RLS,
--     which does not let the GM or a City Admin see city-wide data. So this is a narrow
--     SECURITY DEFINER function that returns one count, and it checks the caller first:
--     the GM may ask for any city; a City Admin only for their own city.

-- ---------------------------------------------------------------------------
-- Weekly roll-up of daily pulses (Monday-start weeks, Africa/Lagos dates)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.eod_pulse_week_rollups
WITH (security_invoker = true) AS
SELECT
  d.user_id,
  d.team_member_id,
  d.pulse_role,
  d.city,
  d.week_start_date,
  count(*)::int AS submitted_days,
  sum(d.merchants_contacted)::int AS merchants_contacted,
  sum(d.merchants_signed_up)::int AS merchants_signed_up,
  sum(d.couriers_contacted)::int AS couriers_contacted,
  sum(d.couriers_recruited)::int AS couriers_recruited,
  count(d.worked_on)::int AS engineer_entries
FROM (
  SELECT
    p.*,
    (p.report_date - (extract(isodow FROM p.report_date)::int - 1)) AS week_start_date
  FROM public.daily_pulses p
) d
GROUP BY d.user_id, d.team_member_id, d.pulse_role, d.city, d.week_start_date;

REVOKE ALL ON public.eod_pulse_week_rollups FROM PUBLIC, anon;
GRANT SELECT ON public.eod_pulse_week_rollups TO authenticated;

-- ---------------------------------------------------------------------------
-- Orders completed for a city within a Lagos date range
-- ---------------------------------------------------------------------------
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
  -- Fail closed. A NULL comparison (no team city) must not pass an IF test, so this is written
  -- as explicit NULL-safe conditions.
  IF NOT public.is_gm()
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
