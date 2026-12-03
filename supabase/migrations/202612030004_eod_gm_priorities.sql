-- EOD Pulse: GM priorities and their status audit trail.
-- New feature. Safe to run more than once.
--
-- Intent:
--   * Only the GM (existing superadmin role) creates, edits, reassigns, publishes and
--     views priorities.
--   * A team member can SELECT only their own PUBLISHED priorities, and can UPDATE only
--     their status. Protected columns are enforced by trigger, because the database role
--     (authenticated) is the same for the GM and team members.
--   * Every status change is recorded in gm_priority_status_events, written only by the
--     trigger. Nobody can write or alter events directly.
--   * Deadlines are stored as timestamptz. The UI and the API interpret and display them
--     on the Africa/Lagos calendar.

CREATE TABLE IF NOT EXISTS public.gm_priorities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  assignee_id UUID NOT NULL REFERENCES public.team_members(id) ON DELETE RESTRICT,
  assignee_user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 4000),
  week_start_date DATE NOT NULL CHECK (extract(isodow FROM week_start_date) = 1),
  deadline_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started', 'in_progress', 'done')),
  is_published BOOLEAN NOT NULL DEFAULT false,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT gm_priorities_published_shape CHECK (is_published = (published_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS gm_priorities_assignee_user_idx
  ON public.gm_priorities (assignee_user_id, is_published, deadline_at);
CREATE INDEX IF NOT EXISTS gm_priorities_assignee_idx ON public.gm_priorities (assignee_id);
CREATE INDEX IF NOT EXISTS gm_priorities_week_idx ON public.gm_priorities (week_start_date);
CREATE INDEX IF NOT EXISTS gm_priorities_deadline_idx ON public.gm_priorities (deadline_at);

CREATE TABLE IF NOT EXISTS public.gm_priority_status_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  priority_id UUID NOT NULL REFERENCES public.gm_priorities(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  from_status TEXT CHECK (from_status IN ('not_started', 'in_progress', 'done')),
  to_status TEXT NOT NULL CHECK (to_status IN ('not_started', 'in_progress', 'done')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gm_priority_status_events_priority_idx
  ON public.gm_priority_status_events (priority_id, created_at);

-- Enforces who may change what. Runs for every insert and update, regardless of client.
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
      RAISE EXCEPTION 'Only the GM can create priorities' USING ERRCODE = '42501';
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
    -- Team member: must be the assignee of a published priority, and may change only status.
    IF OLD.assignee_user_id IS DISTINCT FROM auth.uid() OR NOT OLD.is_published THEN
      RAISE EXCEPTION 'Priority is not assigned to you' USING ERRCODE = '42501';
    END IF;
    IF NEW.assignee_id IS DISTINCT FROM OLD.assignee_id
      OR NEW.assignee_user_id IS DISTINCT FROM OLD.assignee_user_id
      OR NEW.title IS DISTINCT FROM OLD.title
      OR NEW.description IS DISTINCT FROM OLD.description
      OR NEW.week_start_date IS DISTINCT FROM OLD.week_start_date
      OR NEW.deadline_at IS DISTINCT FROM OLD.deadline_at
      OR NEW.is_published IS DISTINCT FROM OLD.is_published
      OR NEW.published_at IS DISTINCT FROM OLD.published_at
      OR NEW.created_by IS DISTINCT FROM OLD.created_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
      RAISE EXCEPTION 'Team members may only update the status of their priority' USING ERRCODE = '42501';
    END IF;
  END IF;

  NEW.created_by := OLD.created_by;
  NEW.created_at := OLD.created_at;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS gm_priorities_guard_trg ON public.gm_priorities;
CREATE TRIGGER gm_priorities_guard_trg
  BEFORE INSERT OR UPDATE ON public.gm_priorities
  FOR EACH ROW EXECUTE FUNCTION public.gm_priorities_guard();

-- Writes the audit trail after the row exists, so the foreign key is satisfied.
CREATE OR REPLACE FUNCTION public.gm_priorities_log_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.gm_priority_status_events (priority_id, actor_user_id, from_status, to_status)
    VALUES (NEW.id, auth.uid(), NULL, NEW.status);
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO public.gm_priority_status_events (priority_id, actor_user_id, from_status, to_status)
    VALUES (NEW.id, auth.uid(), OLD.status, NEW.status);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS gm_priorities_log_status_trg ON public.gm_priorities;
CREATE TRIGGER gm_priorities_log_status_trg
  AFTER INSERT OR UPDATE ON public.gm_priorities
  FOR EACH ROW EXECUTE FUNCTION public.gm_priorities_log_status();

-- ---------------------------------------------------------------------------
-- RLS: gm_priorities
-- ---------------------------------------------------------------------------
ALTER TABLE public.gm_priorities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gm_priorities FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.gm_priorities FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.gm_priorities TO authenticated;
GRANT ALL ON public.gm_priorities TO service_role;

DROP POLICY IF EXISTS gm_priorities_gm_select ON public.gm_priorities;
CREATE POLICY gm_priorities_gm_select
  ON public.gm_priorities FOR SELECT TO authenticated
  USING (public.is_gm());

DROP POLICY IF EXISTS gm_priorities_assignee_select ON public.gm_priorities;
CREATE POLICY gm_priorities_assignee_select
  ON public.gm_priorities FOR SELECT TO authenticated
  USING (assignee_user_id = auth.uid() AND is_published = true);

DROP POLICY IF EXISTS gm_priorities_gm_insert ON public.gm_priorities;
CREATE POLICY gm_priorities_gm_insert
  ON public.gm_priorities FOR INSERT TO authenticated
  WITH CHECK (public.is_gm());

DROP POLICY IF EXISTS gm_priorities_gm_update ON public.gm_priorities;
CREATE POLICY gm_priorities_gm_update
  ON public.gm_priorities FOR UPDATE TO authenticated
  USING (public.is_gm())
  WITH CHECK (public.is_gm());

-- A team member may update only a published priority assigned to them. The trigger
-- then restricts the update to the status column.
DROP POLICY IF EXISTS gm_priorities_assignee_update ON public.gm_priorities;
CREATE POLICY gm_priorities_assignee_update
  ON public.gm_priorities FOR UPDATE TO authenticated
  USING (assignee_user_id = auth.uid() AND is_published = true)
  WITH CHECK (assignee_user_id = auth.uid() AND is_published = true);

-- No DELETE policy and no DELETE grant.

-- ---------------------------------------------------------------------------
-- RLS: gm_priority_status_events (append-only audit trail)
-- ---------------------------------------------------------------------------
ALTER TABLE public.gm_priority_status_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gm_priority_status_events FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.gm_priority_status_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.gm_priority_status_events TO authenticated;
GRANT ALL ON public.gm_priority_status_events TO service_role;

DROP POLICY IF EXISTS gm_priority_events_gm_select ON public.gm_priority_status_events;
CREATE POLICY gm_priority_events_gm_select
  ON public.gm_priority_status_events FOR SELECT TO authenticated
  USING (public.is_gm());

DROP POLICY IF EXISTS gm_priority_events_assignee_select ON public.gm_priority_status_events;
CREATE POLICY gm_priority_events_assignee_select
  ON public.gm_priority_status_events FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.gm_priorities p
      WHERE p.id = gm_priority_status_events.priority_id
        AND p.assignee_user_id = auth.uid()
    )
  );

-- Inserts come only from the AFTER trigger (pg_trigger_depth() > 0). No grant is given to
-- authenticated, so direct inserts are denied twice: by privilege and by this policy.
DROP POLICY IF EXISTS gm_priority_events_trigger_insert ON public.gm_priority_status_events;
CREATE POLICY gm_priority_events_trigger_insert
  ON public.gm_priority_status_events FOR INSERT TO PUBLIC
  WITH CHECK (pg_trigger_depth() > 0 AND actor_user_id IS NOT DISTINCT FROM auth.uid());
