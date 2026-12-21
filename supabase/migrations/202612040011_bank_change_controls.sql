-- Bank change controls (additive only, safe to run more than once):
--   1. payout_bank_accounts: the history of payout accounts for a merchant or courier. One row is active.
--   2. bank_account_change_requests: a change to an existing payout account is requested, reviewed by a
--      different admin, then held for a cooling-off period before it takes effect.
-- Nothing is dropped and no existing rows are changed.

CREATE TABLE IF NOT EXISTS public.payout_bank_accounts (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_type      text NOT NULL CHECK (owner_type IN ('merchant', 'courier')),
    owner_id        uuid NOT NULL,
    bank_name       text,
    bank_code       text,
    account_number  text NOT NULL,
    account_name    text,
    status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
    verified_by     uuid,
    verified_at     timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now(),
    superseded_at   timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS payout_bank_accounts_one_active
    ON public.payout_bank_accounts (owner_type, owner_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS payout_bank_accounts_owner_idx
    ON public.payout_bank_accounts (owner_type, owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.bank_account_change_requests (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_type          text NOT NULL CHECK (owner_type IN ('merchant', 'courier')),
    owner_id            uuid NOT NULL,
    owner_label         text,
    requested_by        uuid,
    old_bank_name       text,
    old_bank_code       text,
    old_account_number  text,
    old_account_name    text,
    new_bank_name       text,
    new_bank_code       text,
    new_account_number  text NOT NULL,
    new_account_name    text,
    status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'rejected', 'applied', 'cancelled')),
    reviewed_by         uuid,
    reviewed_at         timestamptz,
    review_note         text,
    cooling_off_until   timestamptz,
    applied_at          timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT bank_change_reviewer_not_requester CHECK (reviewed_by IS NULL OR requested_by IS NULL OR reviewed_by <> requested_by)
);

CREATE INDEX IF NOT EXISTS bank_change_requests_status_idx
    ON public.bank_account_change_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS bank_change_requests_owner_idx
    ON public.bank_account_change_requests (owner_type, owner_id, status);

ALTER TABLE public.payout_bank_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payout_bank_accounts FROM anon, authenticated;
ALTER TABLE public.bank_account_change_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bank_account_change_requests FROM anon, authenticated;
