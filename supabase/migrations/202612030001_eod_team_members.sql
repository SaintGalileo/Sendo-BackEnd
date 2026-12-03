-- EOD Pulse: team roster and trusted identity helpers.
-- New feature. Safe to run more than once.
--
-- Intent:
--   * public.team_members is the ONLY trusted source of a person's pulse_role and city.
--     Daily and weekly rows copy those values from here by trigger, so a client can
--     never choose its own role or city through a request body.
--   * Helper functions read auth.uid() (set from the backend-minted, short-lived JWT)
--     and are SECURITY DEFINER with a fixed search_path, so policies that call them do
--     not recurse into RLS on public.users or public.team_members.
--   * Every new table has RLS enabled AND forced, and the anon role gets no privileges.

-- ---------------------------------------------------------------------------
-- Time helper: "today" on the Africa/Lagos calendar (WAT, UTC+1, no DST).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.eod_lagos_today()
RETURNS date
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
  SELECT (now() AT TIME ZONE 'Africa/Lagos')::date;
$$;

-- ---------------------------------------------------------------------------
-- Roster
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.team_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE CASCADE,
  pulse_role TEXT NOT NULL CHECK (pulse_role IN ('city_admin', 'engineer')),
  city TEXT CHECK (city IN ('Calabar', 'Uyo')),
  display_name TEXT NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  -- City Admins must have a city; the Engineer must not.
  CONSTRAINT team_members_role_city_shape CHECK (
    (pulse_role = 'city_admin' AND city IS NOT NULL)
    OR (pulse_role = 'engineer' AND city IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS team_members_active_role_city_idx
  ON public.team_members (pulse_role, city)
  WHERE active = true;

-- Roster rows may only point at admin accounts (the EOD team is an admin-console feature).
CREATE OR REPLACE FUNCTION public.team_members_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = NEW.user_id AND u.is_admin = true
  ) THEN
    RAISE EXCEPTION 'Team member must be an existing admin account'
      USING ERRCODE = '22023';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_by := auth.uid();
    NEW.created_at := now();
  ELSE
    NEW.created_by := OLD.created_by;
    NEW.created_at := OLD.created_at;
  END IF;

  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS team_members_guard_trg ON public.team_members;
CREATE TRIGGER team_members_guard_trg
  BEFORE INSERT OR UPDATE ON public.team_members
  FOR EACH ROW EXECUTE FUNCTION public.team_members_guard();

-- ---------------------------------------------------------------------------
-- Identity helpers (used by RLS policies in later migrations)
-- ---------------------------------------------------------------------------

-- Emperor / GM-COO: the existing trusted superadmin role. Re-read from the database on every call.
CREATE OR REPLACE FUNCTION public.is_gm()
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

CREATE OR REPLACE FUNCTION public.is_active_team_member()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.team_members tm
    WHERE tm.user_id = auth.uid()
      AND tm.active = true
  );
$$;

CREATE OR REPLACE FUNCTION public.current_team_city()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT tm.city
  FROM public.team_members tm
  WHERE tm.user_id = auth.uid()
    AND tm.active = true;
$$;

REVOKE ALL ON FUNCTION public.is_gm() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_active_team_member() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.current_team_city() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_gm() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_active_team_member() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.current_team_city() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- RLS on team_members
-- Members may read only their own row. Only the GM may add or change roster rows.
-- There is no DELETE: roster removal is done by setting active = false.
-- ---------------------------------------------------------------------------
ALTER TABLE public.team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_members FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.team_members FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.team_members TO authenticated;
GRANT ALL ON public.team_members TO service_role;

DROP POLICY IF EXISTS team_members_select_own ON public.team_members;
CREATE POLICY team_members_select_own
  ON public.team_members FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS team_members_gm_select ON public.team_members;
CREATE POLICY team_members_gm_select
  ON public.team_members FOR SELECT TO authenticated
  USING (public.is_gm());

DROP POLICY IF EXISTS team_members_gm_insert ON public.team_members;
CREATE POLICY team_members_gm_insert
  ON public.team_members FOR INSERT TO authenticated
  WITH CHECK (public.is_gm());

DROP POLICY IF EXISTS team_members_gm_update ON public.team_members;
CREATE POLICY team_members_gm_update
  ON public.team_members FOR UPDATE TO authenticated
  USING (public.is_gm())
  WITH CHECK (public.is_gm());
