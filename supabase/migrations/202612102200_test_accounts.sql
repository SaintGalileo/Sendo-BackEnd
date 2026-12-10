-- Mark sandbox merchants/couriers so dashboards and finance can exclude them.
ALTER TABLE public.merchants
  ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

ALTER TABLE public.couriers
  ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.merchants.is_test IS
  'Sandbox / QA merchant; exclude from live finance and dashboard rankings.';
COMMENT ON COLUMN public.couriers.is_test IS
  'Sandbox / QA courier; exclude from live finance and dashboard rankings.';

UPDATE public.merchants
SET is_test = true,
    updated_at = now()
WHERE id IN (
  '40aa698e-9baa-4f9f-81c0-5cd07e1fcbc1', -- Cluckin bell
  '8fe4fbfe-10cc-49c4-a3b4-7b2fb2f066c5'  -- Cluckin bell marian
);

UPDATE public.couriers
SET is_test = true,
    updated_at = now()
WHERE id IN (
  '6d03ac99-70cf-4f65-8e37-9bdcafabf8c6' -- Daniel Ogarekpe
);

CREATE INDEX IF NOT EXISTS idx_merchants_is_test ON public.merchants (is_test) WHERE is_test = true;
CREATE INDEX IF NOT EXISTS idx_couriers_is_test ON public.couriers (is_test) WHERE is_test = true;
