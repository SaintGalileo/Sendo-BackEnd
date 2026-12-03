-- EOD Pulse: remove EXECUTE on trigger functions and the Lagos date helper from PUBLIC and anon.
-- Safe to run more than once. Changes permissions only; no data or schema shape changes.
--
-- Why: trigger functions cannot be called outside a trigger, but they should not be callable
-- by anon at all. Triggers fire without an EXECUTE check at run time, so revoking here does not
-- affect the guards. EXECUTE is checked once, when a trigger is created.

REVOKE ALL ON FUNCTION public.team_members_guard() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.daily_pulses_guard() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.weekly_reports_guard() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.gm_priorities_guard() FROM PUBLIC, anon;

-- The Lagos date helper is used by RLS and reporting queries for signed-in users only.
REVOKE ALL ON FUNCTION public.eod_lagos_today() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.eod_lagos_today() TO authenticated, service_role;
