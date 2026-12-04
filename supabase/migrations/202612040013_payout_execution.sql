-- Payout execution tracking (additive only, safe to run more than once).
-- After two approvals the transfer is sent through Paystack. These columns record what happened so a payout
-- can be checked, retried safely, and never sent twice.
-- Nothing is dropped and no existing rows are changed.

ALTER TABLE public.withdrawal_requests
    ADD COLUMN IF NOT EXISTS payout_provider       text,
    ADD COLUMN IF NOT EXISTS payout_reference      text,
    ADD COLUMN IF NOT EXISTS payout_transfer_code  text,
    ADD COLUMN IF NOT EXISTS payout_status         text,
    ADD COLUMN IF NOT EXISTS payout_error          text,
    ADD COLUMN IF NOT EXISTS payout_attempts       integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS payout_attempted_at   timestamptz;

ALTER TABLE public.courier_withdrawal_requests
    ADD COLUMN IF NOT EXISTS payout_provider       text,
    ADD COLUMN IF NOT EXISTS payout_reference      text,
    ADD COLUMN IF NOT EXISTS payout_transfer_code  text,
    ADD COLUMN IF NOT EXISTS payout_status         text,
    ADD COLUMN IF NOT EXISTS payout_error          text,
    ADD COLUMN IF NOT EXISTS payout_attempts       integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS payout_attempted_at   timestamptz;

CREATE INDEX IF NOT EXISTS withdrawal_requests_payout_reference_idx
    ON public.withdrawal_requests (payout_reference) WHERE payout_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS courier_withdrawal_requests_payout_reference_idx
    ON public.courier_withdrawal_requests (payout_reference) WHERE payout_reference IS NOT NULL;
