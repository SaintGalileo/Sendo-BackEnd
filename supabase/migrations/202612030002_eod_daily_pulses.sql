-- EOD Pulse: daily pulses (City Admins: Mon-Sat; Engineer: Mon-Sat).
-- New feature. Safe to run more than once.
--
-- Intent:
--   * One row per user per reporting date (UNIQUE). Repeat submissions update the same row.
--   * Reporting dates are Africa/Lagos calendar dates (date type, not timestamptz).
--     Sunday is not a reporting day. Dates are accepted from today back 14 days only;
--     older rows become read-only.
--   * team_member_id, pulse_role and city are copied from the roster by trigger and are
--     immutable afterwards, so a historic submission keeps the attribution it was made with.
--   * Owners may insert and update only their own rows, and only while they are an active
--     team member (policies below). The GM may read all rows. Nobody may delete a pulse.

CREATE TABLE IF NOT EXISTS public.daily_pulses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  team_member_id UUID NOT NULL REFERENCES public.team_members(id) ON DELETE RESTRICT,
  pulse_role TEXT NOT NULL CHECK (pulse_role IN ('city_admin', 'engineer')),
  city TEXT CHECK (city IN ('Calabar', 'Uyo')),
  report_date DATE NOT NULL,

  -- City Admin fields (non-negative integers, bounded).
  merchants_contacted INTEGER CHECK (merchants_contacted BETWEEN 0 AND 100000),
  merchants_signed_up INTEGER CHECK (merchants_signed_up BETWEEN 0 AND 100000),
  couriers_contacted INTEGER CHECK (couriers_contacted BETWEEN 0 AND 100000),
  couriers_recruited INTEGER CHECK (couriers_recruited BETWEEN 0 AND 100000),
  issues_faced TEXT CHECK (char_length(issues_faced) <= 2000),

  -- Engineer fields.
  worked_on TEXT CHECK (char_length(worked_on) <= 2000),
  challenges TEXT CHECK (char_length(challenges) <= 2000),

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,

  CONSTRAINT daily_pulses_user_date_key UNIQUE (user_id, report_date),
  CONSTRAINT daily_pulses_reporting_day CHECK (extract(isodow FROM report_date) BETWEEN 1 AND 6),
  -- Each role carries exactly its own fields; the other role's fields must be NULL.
  CONSTRAINT daily_pulses_role_shape CHECK (
    (
      pulse_role = 'city_admin'
      AND city IS NOT NULL
      AND merchants_contacted IS NOT NULL
      AND merchants_signed_up IS NOT NULL
      AND couriers_contacted IS NOT NULL
      AND couriers_recruited IS NOT NULL
      AND issues_faced IS NOT NULL
      AND worked_on IS NULL
      AND challenges IS NULL
    )
    OR (
      pulse_role = 'engineer'
      AND city IS NULL
      AND merchants_contacted IS NULL
      AND merchants_signed_up IS NULL
      AND couriers_contacted IS NULL
      AND couriers_recruited IS NULL
      AND issues_faced IS NULL
      AND worked_on IS NOT NULL
      AND challenges IS NOT NULL
    )
  )
);

-- user/date is covered by the UNIQUE index. These cover the other filters.
CREATE INDEX IF NOT EXISTS daily_pulses_city_date_idx ON public.daily_pulses (city, report_date);
CREATE INDEX IF NOT EXISTS daily_pulses_role_date_idx ON public.daily_pulses (pulse_role, report_date);
CREATE INDEX IF NOT EXISTS daily_pulses_report_date_idx ON public.daily_pulses (report_date);

CREATE OR REPLACE FUNCTION public.daily_pulses_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  tm RECORD;
  today date := public.eod_lagos_today();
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

    IF NEW.report_date > today OR NEW.report_date < today - 14 THEN
      RAISE EXCEPTION 'Reporting date is outside the 14-day window' USING ERRCODE = '22023';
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

  -- UPDATE: identity and date are immutable; attribution is preserved from the original row.
  IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.report_date IS DISTINCT FROM OLD.report_date THEN
    RAISE EXCEPTION 'Protected column cannot be changed' USING ERRCODE = '42501';
  END IF;
  IF OLD.report_date < today - 14 THEN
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

DROP TRIGGER IF EXISTS daily_pulses_guard_trg ON public.daily_pulses;
CREATE TRIGGER daily_pulses_guard_trg
  BEFORE INSERT OR UPDATE ON public.daily_pulses
  FOR EACH ROW EXECUTE FUNCTION public.daily_pulses_guard();

-- ---------------------------------------------------------------------------
-- RLS on daily_pulses
-- ---------------------------------------------------------------------------
ALTER TABLE public.daily_pulses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_pulses FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.daily_pulses FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.daily_pulses TO authenticated;
GRANT ALL ON public.daily_pulses TO service_role;

-- Owners see their own rows. Intent: a City Admin or the Engineer never sees a colleague's pulse.
DROP POLICY IF EXISTS daily_pulses_owner_select ON public.daily_pulses;
CREATE POLICY daily_pulses_owner_select
  ON public.daily_pulses FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- The GM (existing superadmin role) reads every pulse across both cities and roles.
DROP POLICY IF EXISTS daily_pulses_gm_select ON public.daily_pulses;
CREATE POLICY daily_pulses_gm_select
  ON public.daily_pulses FOR SELECT TO authenticated
  USING (public.is_gm());

-- Owners may create their own pulse while they are an active team member.
DROP POLICY IF EXISTS daily_pulses_owner_insert ON public.daily_pulses;
CREATE POLICY daily_pulses_owner_insert
  ON public.daily_pulses FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid() AND public.is_active_team_member());

-- Owners may edit their own pulse. The row cannot be moved to another user by the WITH CHECK.
DROP POLICY IF EXISTS daily_pulses_owner_update ON public.daily_pulses;
CREATE POLICY daily_pulses_owner_update
  ON public.daily_pulses FOR UPDATE TO authenticated
  USING (user_id = auth.uid() AND public.is_active_team_member())
  WITH CHECK (user_id = auth.uid());

-- Deliberately no DELETE policy and no DELETE grant: pulses are never deleted by clients.
