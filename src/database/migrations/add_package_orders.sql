-- SENDO Package (User -> Courier) Migration
CREATE TABLE IF NOT EXISTS public.package_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id UUID NOT NULL REFERENCES public.users(id),
    courier_id UUID REFERENCES public.couriers(id),
    direction TEXT NOT NULL CHECK (direction IN ('send', 'pickup_and_bring')),
    vehicle_type TEXT NOT NULL DEFAULT 'bike' CHECK (vehicle_type IN ('bike', 'bicycle', 'car')),
    pickup_address TEXT NOT NULL,
    pickup_lat DOUBLE PRECISION NOT NULL,
    pickup_lng DOUBLE PRECISION NOT NULL,
    pickup_contact_name TEXT NOT NULL,
    pickup_contact_phone TEXT NOT NULL,
    dropoff_address TEXT NOT NULL,
    dropoff_lat DOUBLE PRECISION NOT NULL,
    dropoff_lng DOUBLE PRECISION NOT NULL,
    dropoff_contact_name TEXT NOT NULL,
    dropoff_contact_phone TEXT NOT NULL,
    package_description TEXT NOT NULL,
    package_size TEXT NOT NULL DEFAULT 'small' CHECK (package_size IN ('small', 'medium', 'large')),
    is_fragile BOOLEAN NOT NULL DEFAULT false,
    pickup_photo_url TEXT,
    dropoff_photo_url TEXT,
    pickup_pin TEXT NOT NULL,
    delivery_pin TEXT NOT NULL,
    distance_km NUMERIC(8, 2) NOT NULL DEFAULT 0,
    delivery_fee NUMERIC(12, 2) NOT NULL DEFAULT 0,
    platform_fee NUMERIC(12, 2) NOT NULL DEFAULT 0,
    courier_earning NUMERIC(12, 2) NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (
        status IN (
            'DRAFT',
            'PAID',
            'COURIER_ASSIGNED',
            'AT_PICKUP',
            'PICKED_UP',
            'IN_TRANSIT',
            'DELIVERED',
            'SETTLED',
            'CANCELLED'
        )
    ),
    wallet_tx_ref TEXT UNIQUE,
    accepted_at TIMESTAMPTZ,
    picked_up_at TIMESTAMPTZ,
    delivered_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_package_orders_status ON public.package_orders (status);
CREATE INDEX IF NOT EXISTS idx_package_orders_customer ON public.package_orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_package_orders_courier ON public.package_orders (courier_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.package_wallet_ledger (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id),
    package_order_id UUID REFERENCES public.package_orders(id) ON DELETE CASCADE,
    entry_type TEXT NOT NULL CHECK (entry_type IN ('debit', 'credit', 'refund')),
    amount NUMERIC(12, 2) NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_package_wallet_ledger_user ON public.package_wallet_ledger (user_id, created_at DESC);
