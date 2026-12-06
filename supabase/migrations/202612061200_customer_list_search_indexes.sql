-- Scale-safe customer list search + zone address lookups.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS idx_users_first_name_trgm
  ON public.users USING gin (first_name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_users_last_name_trgm
  ON public.users USING gin (last_name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_users_email_trgm
  ON public.users USING gin (email gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_users_phone_trgm
  ON public.users USING gin (phone gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_users_created_at_non_admin
  ON public.users (created_at DESC)
  WHERE is_admin = false;

CREATE INDEX IF NOT EXISTS idx_addresses_city_state_lower
  ON public.addresses (lower(city), lower(state));
