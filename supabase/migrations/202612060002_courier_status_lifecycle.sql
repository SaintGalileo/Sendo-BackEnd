-- Courier account lifecycle. Do NOT reuse couriers.status — that column is online/offline presence
-- (e.g. offline/online). Lifecycle lives on verification_status.

ALTER TABLE public.couriers
  ADD COLUMN IF NOT EXISTS verification_status text,
  ADD COLUMN IF NOT EXISTS status_reason text,
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz;

-- Existing riders were already operating; treat them as verified.
UPDATE public.couriers
SET verification_status = 'verified',
    verified_at = COALESCE(verified_at, created_at, now())
WHERE verification_status IS NULL OR trim(verification_status) = '';

ALTER TABLE public.couriers
  ALTER COLUMN verification_status SET DEFAULT 'pending_verification';

ALTER TABLE public.couriers
  ALTER COLUMN verification_status SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'couriers_verification_status_check'
  ) THEN
    ALTER TABLE public.couriers
      ADD CONSTRAINT couriers_verification_status_check
      CHECK (verification_status IN (
        'pending_verification',
        'verified',
        'rejected',
        'suspended',
        'inactive'
      ));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS couriers_verification_status_idx
  ON public.couriers (verification_status);

-- Flat pickup-leg fee when no live courier GPS is available (POS / pre-assign quotes).
ALTER TABLE public.delivery_config
  ADD COLUMN IF NOT EXISTS pickup_leg_flat_fee numeric(12, 2) NOT NULL DEFAULT 1000;

COMMENT ON COLUMN public.delivery_config.pickup_leg_flat_fee IS
  'Naira added for courier→store leg when live courier location is unavailable. Super-admins can change this.';

NOTIFY pgrst, 'reload schema';
