-- Additive-only migration for Rental Reports & Analytics.
-- Adds optional reporting columns to public.trips (which already exists with core columns)
-- and ensures orders.module/trip_type exist for backward compatibility.
-- Safe to run multiple times.

ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS payment_method TEXT;
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS trip_type TEXT;
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS vehicle_category TEXT;
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS state TEXT;
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS platform_commission NUMERIC(12, 2);
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS provider_earning NUMERIC(12, 2);
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(12, 2);
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS notes TEXT;

CREATE INDEX IF NOT EXISTS idx_trips_status ON public.trips(status);
CREATE INDEX IF NOT EXISTS idx_trips_provider_id ON public.trips(provider_id);
CREATE INDEX IF NOT EXISTS idx_trips_vehicle_id ON public.trips(vehicle_id);
CREATE INDEX IF NOT EXISTS idx_trips_payment_status ON public.trips(payment_status);
CREATE INDEX IF NOT EXISTS idx_trips_created_at ON public.trips(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trips_city_state ON public.trips(city, state);

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS module TEXT;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS trip_type TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_module ON public.orders(module) WHERE module IS NOT NULL;

NOTIFY pgrst, 'reload schema';
