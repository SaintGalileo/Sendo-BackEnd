-- Couriers had RLS enabled with only an UPDATE policy, so authenticated SELECTs
-- (including the EOD signup pickers) always returned zero rows.
-- Merchants already allow SELECT; mirror that for courier picker reads.
-- Safe to run more than once.

DROP POLICY IF EXISTS "Couriers are viewable by authenticated" ON public.couriers;
CREATE POLICY "Couriers are viewable by authenticated"
  ON public.couriers FOR SELECT TO authenticated
  USING (true);
