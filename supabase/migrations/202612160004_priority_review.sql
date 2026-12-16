-- Employees mark a weekly target done for review, or say they could not achieve it.
-- Only the GM can set status to done. A "could not achieve" row must carry a short statement.

ALTER TABLE public.gm_priorities
  ADD COLUMN IF NOT EXISTS miss_reason TEXT;

ALTER TABLE public.gm_priorities DROP CONSTRAINT IF EXISTS gm_priorities_status_check;
ALTER TABLE public.gm_priorities ADD CONSTRAINT gm_priorities_status_check
  CHECK (status IN ('not_started', 'in_progress', 'pending_review', 'not_achieved', 'done'));

ALTER TABLE public.gm_priorities DROP CONSTRAINT IF EXISTS gm_priorities_miss_reason_check;
ALTER TABLE public.gm_priorities ADD CONSTRAINT gm_priorities_miss_reason_check
  CHECK (status <> 'not_achieved' OR char_length(trim(coalesce(miss_reason, ''))) >= 3);

ALTER TABLE public.gm_priority_status_events DROP CONSTRAINT IF EXISTS gm_priority_status_events_from_status_check;
ALTER TABLE public.gm_priority_status_events DROP CONSTRAINT IF EXISTS gm_priority_status_events_to_status_check;
ALTER TABLE public.gm_priority_status_events ADD CONSTRAINT gm_priority_status_events_from_status_check
  CHECK (from_status IS NULL OR from_status IN ('not_started', 'in_progress', 'pending_review', 'not_achieved', 'done'));
ALTER TABLE public.gm_priority_status_events ADD CONSTRAINT gm_priority_status_events_to_status_check
  CHECK (to_status IN ('not_started', 'in_progress', 'pending_review', 'not_achieved', 'done'));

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
      RAISE EXCEPTION 'Only the GM can confirm a target as done' USING ERRCODE = '42501';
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

REVOKE ALL ON FUNCTION public.gm_priorities_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gm_priorities_guard() TO service_role;
