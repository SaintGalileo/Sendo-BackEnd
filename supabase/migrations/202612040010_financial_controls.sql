-- Financial controls (additive only, safe to run more than once):
--   1. financial_ledger: append-only record of money movements (reuses prevent_row_mutation()).
--   2. Two-person approval columns on withdrawal_requests and courier_withdrawal_requests, with a CHECK that
--      the second approver is a different person from the first.
--   3. orders.platform_commission / orders.tax_amount: per-order breakdown, filled at settlement.
--   4. daily_reconciliations: one row per Lagos business day.
-- Nothing is dropped and no existing rows are changed.

-- 1. Ledger ------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.financial_ledger (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    entry_type    text NOT NULL,
    party_type    text NOT NULL CHECK (party_type IN ('merchant', 'courier', 'platform')),
    party_id      uuid,
    direction     text NOT NULL CHECK (direction IN ('credit', 'debit')),
    amount        numeric(14, 2) NOT NULL CHECK (amount > 0),
    order_id      uuid,
    withdrawal_id uuid,
    reference     text NOT NULL,
    description   text,
    created_by    uuid,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT financial_ledger_reference_key UNIQUE (reference)
);

CREATE INDEX IF NOT EXISTS financial_ledger_party_idx ON public.financial_ledger (party_type, party_id, created_at DESC);
CREATE INDEX IF NOT EXISTS financial_ledger_order_idx ON public.financial_ledger (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS financial_ledger_created_idx ON public.financial_ledger (created_at DESC);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'financial_ledger_append_only' AND tgrelid = 'public.financial_ledger'::regclass
    ) THEN
        CREATE TRIGGER financial_ledger_append_only
            BEFORE UPDATE OR DELETE ON public.financial_ledger
            FOR EACH ROW EXECUTE FUNCTION public.prevent_row_mutation();
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'financial_ledger_no_truncate' AND tgrelid = 'public.financial_ledger'::regclass
    ) THEN
        CREATE TRIGGER financial_ledger_no_truncate
            BEFORE TRUNCATE ON public.financial_ledger
            FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_row_mutation();
    END IF;
END $$;

ALTER TABLE public.financial_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.financial_ledger FROM anon, authenticated;

-- 2. Two-person approvals ------------------------------------------------------------------------------------
ALTER TABLE public.withdrawal_requests
    ADD COLUMN IF NOT EXISTS first_approved_by  uuid,
    ADD COLUMN IF NOT EXISTS first_approved_at  timestamptz,
    ADD COLUMN IF NOT EXISTS second_approved_by uuid,
    ADD COLUMN IF NOT EXISTS second_approved_at timestamptz,
    ADD COLUMN IF NOT EXISTS paid_at            timestamptz,
    ADD COLUMN IF NOT EXISTS payout_reference   text;

ALTER TABLE public.courier_withdrawal_requests
    ADD COLUMN IF NOT EXISTS first_approved_by  uuid,
    ADD COLUMN IF NOT EXISTS first_approved_at  timestamptz,
    ADD COLUMN IF NOT EXISTS second_approved_by uuid,
    ADD COLUMN IF NOT EXISTS second_approved_at timestamptz,
    ADD COLUMN IF NOT EXISTS paid_at            timestamptz,
    ADD COLUMN IF NOT EXISTS payout_reference   text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'withdrawal_requests_two_person_check' AND conrelid = 'public.withdrawal_requests'::regclass
    ) THEN
        ALTER TABLE public.withdrawal_requests
            ADD CONSTRAINT withdrawal_requests_two_person_check
            CHECK (second_approved_by IS NULL OR (first_approved_by IS NOT NULL AND second_approved_by <> first_approved_by));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'courier_withdrawal_requests_two_person_check' AND conrelid = 'public.courier_withdrawal_requests'::regclass
    ) THEN
        ALTER TABLE public.courier_withdrawal_requests
            ADD CONSTRAINT courier_withdrawal_requests_two_person_check
            CHECK (second_approved_by IS NULL OR (first_approved_by IS NOT NULL AND second_approved_by <> first_approved_by));
    END IF;
END $$;

-- 3. Per-order breakdown -------------------------------------------------------------------------------------
ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS platform_commission numeric(12, 2),
    ADD COLUMN IF NOT EXISTS tax_amount          numeric(12, 2);

-- 4. Daily reconciliation ------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.daily_reconciliations (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_date       date NOT NULL UNIQUE,
    orders_count        integer NOT NULL DEFAULT 0,
    gross_order_value   numeric(14, 2) NOT NULL DEFAULT 0,
    merchant_credits    numeric(14, 2) NOT NULL DEFAULT 0,
    courier_credits     numeric(14, 2) NOT NULL DEFAULT 0,
    platform_commission numeric(14, 2) NOT NULL DEFAULT 0,
    payouts_debited     numeric(14, 2) NOT NULL DEFAULT 0,
    status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reconciled')),
    notes               text,
    reconciled_by       uuid,
    reconciled_at       timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.daily_reconciliations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.daily_reconciliations FROM anon, authenticated;
