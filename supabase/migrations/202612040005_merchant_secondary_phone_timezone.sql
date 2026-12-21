-- Additive only: a second contact number and a per-merchant time zone.
-- Existing merchants default to Lagos, which is what availability checks already assumed.
ALTER TABLE public.merchants ADD COLUMN IF NOT EXISTS secondary_phone text;
ALTER TABLE public.merchants ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'Africa/Lagos';
