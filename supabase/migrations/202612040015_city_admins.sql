-- City admins: the admin on the ground for each state. A payout needs a super admin and the city admin for the
-- payee's state. Additive only.
CREATE TABLE IF NOT EXISTS public.city_admins (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    state         text NOT NULL,
    admin_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    created_by    uuid,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS city_admins_state_user_uniq
    ON public.city_admins (lower(state), admin_user_id);
CREATE INDEX IF NOT EXISTS city_admins_user_idx ON public.city_admins (admin_user_id);

ALTER TABLE public.city_admins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.city_admins FROM anon, authenticated;

-- Blessing (Uyo, Akwa Ibom) and Margaret (Calabar, Cross River).
INSERT INTO public.city_admins (state, admin_user_id)
SELECT 'Akwa Ibom', id FROM public.users WHERE email = 'blairbalogun@gmail.com' AND is_admin = true
ON CONFLICT DO NOTHING;

INSERT INTO public.city_admins (state, admin_user_id)
SELECT 'Cross River', id FROM public.users WHERE email = 'margretnathaniel1@gmail.com' AND is_admin = true
ON CONFLICT DO NOTHING;
