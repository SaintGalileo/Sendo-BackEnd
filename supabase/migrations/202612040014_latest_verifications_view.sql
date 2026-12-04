-- The newest KYC submission per merchant. The queue reads this so a merchant who resubmitted shows once.
-- Additive only: a new view, nothing dropped or changed.
CREATE OR REPLACE VIEW public.latest_merchant_verifications AS
SELECT DISTINCT ON (merchant_id) *
FROM public.merchant_verifications
ORDER BY merchant_id, created_at DESC;

REVOKE ALL ON public.latest_merchant_verifications FROM anon, authenticated;
