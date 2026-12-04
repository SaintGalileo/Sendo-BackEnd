-- KYC controls (additive only, safe to run more than once):
--   1. kyc_region_officers: which verification officers cover which state. State '*' is the default pool.
--   2. merchant_verifications: officer assignment, uploaded evidence and physical inspection fields.
--   3. A private storage bucket for KYC evidence. Files are served through short-lived signed links.
-- Nothing is dropped and no existing rows are changed.

CREATE TABLE IF NOT EXISTS public.kyc_region_officers (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    state            text NOT NULL,
    officer_user_id  uuid NOT NULL,
    created_by       uuid,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT kyc_region_officers_unique UNIQUE (state, officer_user_id)
);
CREATE INDEX IF NOT EXISTS kyc_region_officers_state_idx ON public.kyc_region_officers (lower(state));

ALTER TABLE public.kyc_region_officers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.kyc_region_officers FROM anon, authenticated;

ALTER TABLE public.merchant_verifications
    ADD COLUMN IF NOT EXISTS assigned_officer_id            uuid,
    ADD COLUMN IF NOT EXISTS assigned_at                    timestamptz,
    ADD COLUMN IF NOT EXISTS kyc_documents                  jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS inspection_status              text NOT NULL DEFAULT 'not_started',
    ADD COLUMN IF NOT EXISTS inspection_date                date,
    ADD COLUMN IF NOT EXISTS inspected_by                   uuid,
    ADD COLUMN IF NOT EXISTS inspection_notes               text,
    ADD COLUMN IF NOT EXISTS inspection_address_confirmed   boolean,
    ADD COLUMN IF NOT EXISTS inspection_storefront_matches  boolean,
    ADD COLUMN IF NOT EXISTS inspection_latitude            numeric,
    ADD COLUMN IF NOT EXISTS inspection_longitude           numeric,
    ADD COLUMN IF NOT EXISTS inspection_completed_at        timestamptz;

CREATE INDEX IF NOT EXISTS merchant_verifications_officer_idx
    ON public.merchant_verifications (assigned_officer_id, status);
CREATE INDEX IF NOT EXISTS merchant_verifications_merchant_idx
    ON public.merchant_verifications (merchant_id, created_at DESC);

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'kyc-documents',
    'kyc-documents',
    false,
    8388608,
    ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO NOTHING;
