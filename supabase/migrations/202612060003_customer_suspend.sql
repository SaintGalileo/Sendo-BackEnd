-- Customer suspend / unblock (admin parity)
ALTER TABLE IF EXISTS public.users
  ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN public.users.is_suspended IS 'When true, the customer cannot sign in or use authenticated consumer APIs.';

CREATE INDEX IF NOT EXISTS idx_users_is_suspended
  ON public.users (is_suspended)
  WHERE is_suspended = TRUE;