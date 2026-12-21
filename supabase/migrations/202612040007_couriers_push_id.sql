-- Additive only. The courier push-id endpoint and push sender both read couriers.push_id,
-- but the column was never created, so courier push registration and delivery failed.
ALTER TABLE public.couriers ADD COLUMN IF NOT EXISTS push_id text;
