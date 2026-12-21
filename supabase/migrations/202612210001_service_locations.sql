-- Served State & City directory managed from Admin Dashboard
CREATE TABLE IF NOT EXISTS public.service_locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  country TEXT NOT NULL DEFAULT 'Nigeria',
  state TEXT NOT NULL,
  city TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_service_locations_unique_place
  ON public.service_locations (lower(country), lower(state), lower(city));

CREATE INDEX IF NOT EXISTS idx_service_locations_active
  ON public.service_locations (is_active, state, city);

-- Seed initial active city
INSERT INTO public.service_locations (country, state, city, is_active)
VALUES ('Nigeria', 'Cross River', 'Calabar', true)
ON CONFLICT ((lower(country)), (lower(state)), (lower(city))) DO NOTHING;
