-- SENDO Errand System Migration
-- Adds verified_stores, errand_orders, errand_stops, errand_wallet_ledger,
-- and pending_balance on wallets for 24h courier settlement holds.

ALTER TABLE IF EXISTS public.wallets
ADD COLUMN IF NOT EXISTS pending_balance NUMERIC(12, 2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.verified_stores (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    city TEXT NOT NULL,
    address TEXT,
    category TEXT DEFAULT 'general',
    bank_code TEXT NOT NULL,
    bank_name TEXT,
    account_number TEXT NOT NULL,
    account_name TEXT NOT NULL,
    paystack_recipient_code TEXT,
    active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_verified_stores_city_active
    ON public.verified_stores (city, active);

CREATE TABLE IF NOT EXISTS public.errand_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id UUID NOT NULL REFERENCES public.users(id),
    courier_id UUID REFERENCES public.couriers(id),
    vehicle_type TEXT NOT NULL CHECK (vehicle_type IN ('bike', 'car')),
    stops_count INTEGER NOT NULL CHECK (stops_count >= 1),
    errand_fee NUMERIC(12, 2) NOT NULL DEFAULT 0,
    delivery_fee NUMERIC(12, 2) NOT NULL DEFAULT 0,
    courier_delivery_cut NUMERIC(12, 2) NOT NULL DEFAULT 0,
    basket_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    service_fee NUMERIC(12, 2) NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (
        status IN (
            'DRAFT',
            'FEES_PAID',
            'COURIER_ASSIGNED',
            'AT_STORE',
            'BILL_SUBMITTED',
            'BASKET_PAID',
            'STORE_PAID',
            'IN_TRANSIT',
            'DELIVERED',
            'SETTLED',
            'CANCELLED_BEFORE_SHOP',
            'CANCELLED_UNPAID_BILL',
            'DISPUTED'
        )
    ),
    delivery_pin TEXT NOT NULL,
    delivery_address TEXT NOT NULL,
    delivery_lat DOUBLE PRECISION,
    delivery_lng DOUBLE PRECISION,
    notes TEXT,
    fees_payment_ref TEXT UNIQUE,
    basket_payment_ref TEXT,
    dispute_reason TEXT,
    accepted_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    unlock_at TIMESTAMPTZ,
    settled_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_errand_orders_status ON public.errand_orders (status);
CREATE INDEX IF NOT EXISTS idx_errand_orders_customer ON public.errand_orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_errand_orders_courier ON public.errand_orders (courier_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.errand_stops (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    errand_order_id UUID NOT NULL REFERENCES public.errand_orders(id) ON DELETE CASCADE,
    stop_index INTEGER NOT NULL DEFAULT 0,
    store_id UUID REFERENCES public.verified_stores(id),
    store_name TEXT NOT NULL,
    store_address TEXT,
    shopping_list JSONB NOT NULL DEFAULT '[]'::jsonb,
    bill_photo_url TEXT,
    final_receipt_photo_url TEXT,
    stop_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    service_fee NUMERIC(12, 2) NOT NULL DEFAULT 0,
    bank_code TEXT,
    bank_name TEXT,
    account_number TEXT,
    resolved_account_name TEXT,
    requires_ops_approval BOOLEAN NOT NULL DEFAULT false,
    ops_account_approved BOOLEAN NOT NULL DEFAULT false,
    ops_flag_reason TEXT,
    paystack_recipient_code TEXT,
    paystack_transfer_ref TEXT UNIQUE,
    transfer_status TEXT DEFAULT 'pending' CHECK (
        transfer_status IN ('pending', 'ops_queued', 'processing', 'success', 'failed', 'reversed')
    ),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
        status IN (
            'PENDING',
            'AT_STORE',
            'BILL_SUBMITTED',
            'BASKET_PAID',
            'STORE_PAID',
            'RECEIPT_UPLOADED',
            'CANCELLED'
        )
    ),
    bill_submitted_at TIMESTAMPTZ,
    reminder_sent_at TIMESTAMPTZ,
    basket_payment_ref TEXT UNIQUE,
    basket_paid_at TIMESTAMPTZ,
    store_paid_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_errand_stops_order ON public.errand_stops (errand_order_id, stop_index);
CREATE INDEX IF NOT EXISTS idx_errand_stops_status ON public.errand_stops (status, bill_submitted_at);

CREATE TABLE IF NOT EXISTS public.errand_wallet_ledger (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id),
    errand_order_id UUID REFERENCES public.errand_orders(id),
    errand_stop_id UUID REFERENCES public.errand_stops(id),
    entry_type TEXT NOT NULL CHECK (entry_type IN ('debit', 'credit', 'hold', 'release', 'payout', 'refund')),
    balance_bucket TEXT NOT NULL DEFAULT 'available' CHECK (balance_bucket IN ('available', 'pending')),
    amount NUMERIC(12, 2) NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    description TEXT,
    unlock_at TIMESTAMPTZ,
    released_at TIMESTAMPTZ,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_errand_wallet_ledger_user ON public.errand_wallet_ledger (user_id, created_at DESC);
