-- One open withdrawal per merchant or courier. A second pending insert fails even if two
-- confirms race. Rejected, approved and paid rows are not in the index, so a denial can be retried.

CREATE UNIQUE INDEX IF NOT EXISTS withdrawal_requests_one_pending_per_merchant
    ON public.withdrawal_requests (merchant_id)
    WHERE status = 'pending';

CREATE UNIQUE INDEX IF NOT EXISTS courier_withdrawal_requests_one_pending_per_courier
    ON public.courier_withdrawal_requests (courier_id)
    WHERE status = 'pending';
