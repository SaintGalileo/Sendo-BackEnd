-- Add gross, commission, and net tracking columns for merchant earnings & ledger entries
ALTER TABLE IF EXISTS public.merchant_earnings
    ADD COLUMN IF NOT EXISTS gross_earnings NUMERIC(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.merchant_earning_entries
    ADD COLUMN IF NOT EXISTS gross_amount NUMERIC(12, 2),
    ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS commission_pct NUMERIC(5, 2) NOT NULL DEFAULT 0;
