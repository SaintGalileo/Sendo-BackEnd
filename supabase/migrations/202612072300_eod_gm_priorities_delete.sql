-- Allow the GM to delete a weekly target / priority. Status-event rows cascade.
-- Safe to run more than once.

GRANT SELECT, INSERT, UPDATE, DELETE ON public.gm_priorities TO authenticated;

DROP POLICY IF EXISTS gm_priorities_gm_delete ON public.gm_priorities;
CREATE POLICY gm_priorities_gm_delete
  ON public.gm_priorities FOR DELETE TO authenticated
  USING (public.is_gm());
