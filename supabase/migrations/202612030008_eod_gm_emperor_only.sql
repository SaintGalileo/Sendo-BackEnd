-- EOD Pulse: GM access is tied to the Emperor's account only.
-- Safe to run more than once.
--
-- Intent:
--   * Several accounts are super admins (the Engineer needs that flag for the admin console),
--     so the super_admin flag alone must not grant GM access to EOD data.
--   * public.is_gm() now also requires the Emperor's email. It is the single source of truth:
--     RLS policies, eod_orders_completed(), and the backend's GM checks all call it.
--   * Emails are compared case-insensitively.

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
      AND lower(u.email) = 'enwonontuk20@gmail.com'
  );
$$;

REVOKE ALL ON FUNCTION public.is_gm() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_gm() TO authenticated, service_role;
