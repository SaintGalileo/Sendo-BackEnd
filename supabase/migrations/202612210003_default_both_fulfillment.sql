-- Default all stores to support both delivery and self-pickup
ALTER TABLE public.merchants
  ALTER COLUMN fulfillment_modes SET DEFAULT 'both',
  ALTER COLUMN is_pickup_only SET DEFAULT false;

UPDATE public.merchants
SET fulfillment_modes = 'both',
    is_pickup_only = false
WHERE fulfillment_modes IS DISTINCT FROM 'both'
   OR is_pickup_only IS DISTINCT FROM false;
