-- Customer-wise coupons: a coupon with customer_id can only be applied by that customer.
-- Additive and nullable; existing coupons stay valid for everyone.
ALTER TABLE public.coupons ADD COLUMN IF NOT EXISTS customer_id UUID REFERENCES public.users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_coupons_customer_id ON public.coupons(customer_id) WHERE customer_id IS NOT NULL;
