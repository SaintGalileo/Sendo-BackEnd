-- Two-person balance corrections for merchants and couriers. Money moves only after the second approval.

CREATE TABLE IF NOT EXISTS public.balance_adjustments (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    party_type          text NOT NULL CHECK (party_type IN ('merchant', 'courier')),
    party_id            uuid NOT NULL,
    direction           text NOT NULL CHECK (direction IN ('credit', 'debit')),
    amount              numeric(14, 2) NOT NULL CHECK (amount > 0),
    reason              text NOT NULL,
    status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    first_approved_by   uuid,
    first_approved_at   timestamptz,
    second_approved_by  uuid,
    second_approved_at  timestamptz,
    rejection_reason    text,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT balance_adjustments_two_person_check
        CHECK (second_approved_by IS NULL OR (first_approved_by IS NOT NULL AND second_approved_by <> first_approved_by))
);

CREATE INDEX IF NOT EXISTS balance_adjustments_party_idx
    ON public.balance_adjustments (party_type, party_id, status);

CREATE INDEX IF NOT EXISTS balance_adjustments_pending_idx
    ON public.balance_adjustments (created_at DESC)
    WHERE status = 'pending';

ALTER TABLE public.balance_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.balance_adjustments FROM anon, authenticated;
