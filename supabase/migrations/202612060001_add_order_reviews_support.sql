-- Ensure reviews table and rating columns exist for order completion ratings (merchant + courier)
CREATE TABLE IF NOT EXISTS public.reviews (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    merchant_id UUID REFERENCES public.merchants(id) ON DELETE CASCADE,
    courier_id UUID REFERENCES public.couriers(id) ON DELETE CASCADE,
    order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
    rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    comment TEXT DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.reviews
    ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL;

ALTER TABLE public.merchants
    ADD COLUMN IF NOT EXISTS rating NUMERIC(3, 2) DEFAULT 5.0;

ALTER TABLE public.couriers
    ADD COLUMN IF NOT EXISTS rating NUMERIC(3, 2) DEFAULT 5.0;

CREATE INDEX IF NOT EXISTS idx_reviews_merchant_id ON public.reviews(merchant_id);
CREATE INDEX IF NOT EXISTS idx_reviews_courier_id ON public.reviews(courier_id);
CREATE INDEX IF NOT EXISTS idx_reviews_order_id ON public.reviews(order_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_unique_order_merchant
    ON public.reviews(user_id, order_id, merchant_id)
    WHERE order_id IS NOT NULL AND merchant_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_unique_order_courier
    ON public.reviews(user_id, order_id, courier_id)
    WHERE order_id IS NOT NULL AND courier_id IS NOT NULL;

NOTIFY pgrst, 'reload schema';
