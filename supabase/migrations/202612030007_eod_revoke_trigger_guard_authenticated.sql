-- EOD Pulse: trigger guard functions are not callable by any API role.
-- Safe to run more than once. Permissions only; no data or schema shape changes.
--
-- Least privilege: these functions only run as triggers. Triggers do not check EXECUTE when they
-- fire (the check happens once, at CREATE TRIGGER), so removing EXECUTE from API roles does not
-- affect them. Completes the revoke started in 202612030006 for the authenticated role.

REVOKE ALL ON FUNCTION public.team_members_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.daily_pulses_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.weekly_reports_guard() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.gm_priorities_guard() FROM PUBLIC, anon, authenticated;
