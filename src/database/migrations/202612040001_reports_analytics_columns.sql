-- Additive-only migration for Reports & Analytics columns.
-- Safe to run multiple times; never drops or alters existing data destructively.

ALTER TABLE public.courier_earnings
  ADD COLUMN IF NOT EXISTS method TEXT,
  ADD COLUMN IF NOT EXISTS reference TEXT,
  ADD COLUMN IF NOT EXISTS description TEXT;

ALTER TABLE public.transactions
  ADD COLUMN IF NOT EXISTS merchant_id UUID REFERENCES public.merchants(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS courier_id UUID REFERENCES public.couriers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payment_method TEXT;

CREATE INDEX IF NOT EXISTS idx_transactions_merchant_id
  ON public.transactions (merchant_id)
  WHERE merchant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_courier_id
  ON public.transactions (courier_id)
  WHERE courier_id IS NOT NULL;

ALTER TABLE public.disbursements
  ADD COLUMN IF NOT EXISTS reference TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS disbursed_by UUID;

NOTIFY pgrst, 'reload schema';
