-- Leaderboard facts. Returns counts only (no issues, notes, or reflections) so roster
-- members can see the chart without reading each other's pulses.
-- Safe to run more than once.

CREATE OR REPLACE FUNCTION public.eod_leaderboard_facts(
  p_from date,
  p_to date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '42501';
  END IF;
  IF NOT public.is_gm() AND NOT public.is_eod_reader() AND NOT public.is_active_team_member() THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'Invalid date range' USING ERRCODE = '22023';
  END IF;

  RETURN jsonb_build_object(
    'people', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', tm.user_id,
        'displayName', tm.display_name,
        'pulseRole', tm.pulse_role,
        'city', tm.city
      ) ORDER BY tm.display_name)
      FROM public.team_members tm
      WHERE tm.active = true
    ), '[]'::jsonb),
    'pulses', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', dp.user_id,
        'date', dp.report_date,
        'late', dp.submitted_late,
        'merchantsSignedUp', COALESCE(dp.merchants_signed_up, 0),
        'couriersRecruited', COALESCE(dp.couriers_recruited, 0)
      ))
      FROM public.daily_pulses dp
      WHERE dp.report_date BETWEEN p_from AND p_to
    ), '[]'::jsonb),
    'weeklies', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', wr.user_id,
        'weekStart', wr.week_start_date,
        'socialPosts', CASE
          WHEN wr.status = 'submitted' AND wr.pulse_role = 'city_admin' THEN COALESCE(wr.social_media_post_count, 0)
          ELSE 0
        END,
        'tasksDone', CASE
          WHEN wr.status = 'submitted' AND wr.pulse_role = 'engineer' THEN (
            SELECT count(*)::int
            FROM jsonb_array_elements(COALESCE(wr.task_status, '[]'::jsonb)) elem
            WHERE elem->>'status' = 'done'
          )
          ELSE 0
        END
      ))
      FROM public.weekly_reports wr
      WHERE wr.week_start_date BETWEEN (p_from - (EXTRACT(ISODOW FROM p_from)::int - 1)) AND p_to
    ), '[]'::jsonb),
    'targets', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', gp.assignee_user_id,
        'weekStart', gp.week_start_date,
        'total', gp.total,
        'done', gp.done
      ))
      FROM (
        SELECT
          assignee_user_id,
          week_start_date,
          count(*)::int AS total,
          count(*) FILTER (WHERE status = 'done')::int AS done
        FROM public.gm_priorities
        WHERE is_published = true
          AND week_start_date BETWEEN (p_from - (EXTRACT(ISODOW FROM p_from)::int - 1)) AND p_to
        GROUP BY assignee_user_id, week_start_date
      ) gp
    ), '[]'::jsonb),
    'orders', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'city', o.city,
        'date', o.lagos_date,
        'count', o.delivered
      ))
      FROM (
        SELECT
          CASE lower(btrim(m.city))
            WHEN 'calabar' THEN 'Calabar'
            WHEN 'uyo' THEN 'Uyo'
          END AS city,
          (o.created_at AT TIME ZONE 'Africa/Lagos')::date AS lagos_date,
          count(*)::int AS delivered
        FROM public.orders o
        JOIN public.merchants m ON m.id = o.merchant_id
        WHERE o.status::text = 'delivered'
          AND lower(btrim(m.city)) IN ('calabar', 'uyo')
          AND (o.created_at AT TIME ZONE 'Africa/Lagos')::date BETWEEN p_from AND p_to
        GROUP BY 1, 2
      ) o
    ), '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.eod_leaderboard_facts(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.eod_leaderboard_facts(date, date) TO authenticated, service_role;
