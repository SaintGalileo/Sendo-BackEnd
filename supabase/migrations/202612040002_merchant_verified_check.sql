-- Additive: one CHECK constraint, no drops, no data changes.
-- verification_status is the single source of truth; `verified` must agree with it.
-- Every existing row already satisfies this (checked before applying).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.merchants'::regclass
      AND conname = 'merchants_verified_matches_status'
  ) THEN
    ALTER TABLE public.merchants
      ADD CONSTRAINT merchants_verified_matches_status
      CHECK (COALESCE(verified, false) = COALESCE(verification_status = 'verified', false));
  END IF;
END
$$;
