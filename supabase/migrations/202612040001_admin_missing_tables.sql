-- Additive only: creates tables the backend already queries but the live database lacked,
-- and adds the merchant discount column. Every statement is idempotent (IF NOT EXISTS).
-- RLS is enabled on every new table; the backend uses the service role, which bypasses RLS.

-- ── Reviews (store and courier ratings) ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.reviews (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID REFERENCES public.users(id) ON DELETE SET NULL,
    merchant_id UUID REFERENCES public.merchants(id) ON DELETE CASCADE,
    courier_id  UUID REFERENCES public.couriers(id) ON DELETE CASCADE,
    order_id    UUID REFERENCES public.orders(id) ON DELETE SET NULL,
    rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment     TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (merchant_id IS NOT NULL OR courier_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_reviews_merchant_id ON public.reviews(merchant_id);
CREATE INDEX IF NOT EXISTS idx_reviews_courier_id ON public.reviews(courier_id);
CREATE INDEX IF NOT EXISTS idx_reviews_user_id ON public.reviews(user_id);
CREATE INDEX IF NOT EXISTS idx_reviews_order_id ON public.reviews(order_id);

-- ── Refunds ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.refunds (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id         UUID REFERENCES public.orders(id) ON DELETE SET NULL,
    user_id          UUID REFERENCES public.users(id) ON DELETE SET NULL,
    amount           NUMERIC(12,2) NOT NULL DEFAULT 0,
    status           TEXT NOT NULL DEFAULT 'pending',
    reason           TEXT,
    rejection_reason TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_refunds_order_id ON public.refunds(order_id);
CREATE INDEX IF NOT EXISTS idx_refunds_user_id ON public.refunds(user_id);
CREATE INDEX IF NOT EXISTS idx_refunds_status ON public.refunds(status);

-- ── Disbursements (store and courier payout batches) ─────────────────────────
CREATE TABLE IF NOT EXISTS public.disbursements (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type        TEXT NOT NULL CHECK (type IN ('store', 'courier')),
    merchant_id UUID REFERENCES public.merchants(id) ON DELETE SET NULL,
    courier_id  UUID REFERENCES public.couriers(id) ON DELETE SET NULL,
    amount      NUMERIC(12,2) NOT NULL DEFAULT 0,
    status      TEXT NOT NULL DEFAULT 'pending',
    reference   TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_disbursements_type ON public.disbursements(type);
CREATE INDEX IF NOT EXISTS idx_disbursements_status ON public.disbursements(status);
CREATE INDEX IF NOT EXISTS idx_disbursements_created_at ON public.disbursements(created_at);
CREATE INDEX IF NOT EXISTS idx_disbursements_merchant_id ON public.disbursements(merchant_id);
CREATE INDEX IF NOT EXISTS idx_disbursements_courier_id ON public.disbursements(courier_id);

-- ── Notifications (in-app history) ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.notifications (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID REFERENCES public.users(id) ON DELETE CASCADE,
    title      TEXT,
    message    TEXT,
    type       TEXT,
    is_read    BOOLEAN NOT NULL DEFAULT false,
    data       JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON public.notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON public.notifications(created_at);

-- ── Promotional banners ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.banners (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title      TEXT NOT NULL,
    url        TEXT,
    zone       TEXT NOT NULL DEFAULT 'all',
    status     TEXT NOT NULL DEFAULT 'active',
    priority   INTEGER NOT NULL DEFAULT 1,
    image_url  TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_banners_status ON public.banners(status);

-- ── Advertisements ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.advertisements (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title      TEXT NOT NULL,
    target_url TEXT,
    zone       TEXT NOT NULL DEFAULT 'all',
    position   TEXT NOT NULL DEFAULT 'top',
    status     TEXT NOT NULL DEFAULT 'active',
    image_url  TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_advertisements_status ON public.advertisements(status);

-- ── Campaigns ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.campaigns (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title            TEXT NOT NULL,
    description      TEXT,
    target_url       TEXT,
    image_url        TEXT,
    discount_percent NUMERIC(5,2),
    status           TEXT NOT NULL DEFAULT 'active',
    starts_at        TIMESTAMPTZ,
    ends_at          TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_campaigns_status ON public.campaigns(status);

-- ── Promotions (campaign, banner, or advertisement type from the admin form) ─
CREATE TABLE IF NOT EXISTS public.promotions (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title            TEXT NOT NULL,
    type             TEXT NOT NULL DEFAULT 'campaign',
    store_name       TEXT,
    placement        TEXT,
    discount_percent NUMERIC(5,2),
    target_url       TEXT,
    description      TEXT,
    image_url        TEXT,
    starts_at        TIMESTAMPTZ,
    ends_at          TIMESTAMPTZ,
    status           TEXT NOT NULL DEFAULT 'active',
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_promotions_status ON public.promotions(status);
CREATE INDEX IF NOT EXISTS idx_promotions_type ON public.promotions(type);

-- ── Delivery vehicle categories ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.vehicle_categories (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name          TEXT NOT NULL,
    description   TEXT,
    status        BOOLEAN NOT NULL DEFAULT true,
    base_fee      NUMERIC(12,2) NOT NULL DEFAULT 0,
    per_km_charge NUMERIC(12,2) NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Courier order rejections (so a rejected order is not shown again) ───────
CREATE TABLE IF NOT EXISTS public.courier_order_rejections (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    courier_id UUID NOT NULL REFERENCES public.couriers(id) ON DELETE CASCADE,
    order_id   UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (courier_id, order_id)
);
CREATE INDEX IF NOT EXISTS idx_courier_order_rejections_order_id ON public.courier_order_rejections(order_id);

-- ── Payment webhook log (same definition as the earlier migration file) ─────
CREATE TABLE IF NOT EXISTS public.payment_notifications (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider      TEXT NOT NULL DEFAULT 'seerbit',
    payload       JSONB NOT NULL,
    status        TEXT DEFAULT 'received',
    error_message TEXT,
    created_at    TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_notifications_provider ON public.payment_notifications(provider);
CREATE INDEX IF NOT EXISTS idx_payment_notifications_status ON public.payment_notifications(status);
CREATE INDEX IF NOT EXISTS idx_payment_notifications_created_at ON public.payment_notifications(created_at);

-- ── Rental trips (rental module is still in the admin navigation) ───────────
CREATE TABLE IF NOT EXISTS public.trips (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    trip_number  TEXT,
    provider_id  TEXT,
    vehicle_id   TEXT,
    customer_id  UUID REFERENCES public.users(id) ON DELETE SET NULL,
    status       TEXT NOT NULL DEFAULT 'pending',
    amount       NUMERIC(12,2) NOT NULL DEFAULT 0,
    starts_at    TIMESTAMPTZ,
    ends_at      TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_trips_created_at ON public.trips(created_at);
CREATE INDEX IF NOT EXISTS idx_trips_customer_id ON public.trips(customer_id);

-- ── Store discount (percentage a merchant offers across the store) ──────────
ALTER TABLE public.merchants ADD COLUMN IF NOT EXISTS discount NUMERIC(5,2) NOT NULL DEFAULT 0;

-- ── Row-level security on every new table (service role bypasses RLS) ──────
ALTER TABLE public.reviews                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refunds                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.disbursements            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.banners                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.advertisements           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.campaigns                ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.promotions               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicle_categories       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.courier_order_rejections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_notifications    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trips                    ENABLE ROW LEVEL SECURITY;
