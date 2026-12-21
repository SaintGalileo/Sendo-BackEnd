-- Admin security hardening (additive only):
--   1. admin_sessions: server-side record of every admin session so a token can be revoked before it expires.
--   2. users.admin_role: optional role for granular permissions. NULL keeps today's access, so nobody loses access on deploy.
--   3. prevent_row_mutation(): append-only guard, applied to admin_audit_logs (reused later for the financial ledger).
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS public.admin_sessions (
    id             uuid PRIMARY KEY,
    user_id        uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    device         text,
    user_agent     text,
    ip             text,
    created_at     timestamptz NOT NULL DEFAULT now(),
    expires_at     timestamptz NOT NULL,
    last_seen_at   timestamptz,
    revoked_at     timestamptz,
    revoked_reason text,
    revoked_by     uuid
);

CREATE INDEX IF NOT EXISTS admin_sessions_user_active_idx
    ON public.admin_sessions (user_id)
    WHERE revoked_at IS NULL;

ALTER TABLE public.admin_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS admin_role text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'users_admin_role_check'
          AND conrelid = 'public.users'::regclass
    ) THEN
        ALTER TABLE public.users
            ADD CONSTRAINT users_admin_role_check
            CHECK (
                admin_role IS NULL
                OR admin_role IN ('finance_approver', 'verification_officer', 'operations_admin', 'support_admin')
            );
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.prevent_row_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    RAISE EXCEPTION '% on % is not allowed: this table is append-only', TG_OP, TG_TABLE_NAME
        USING ERRCODE = 'restrict_violation';
END;
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'admin_audit_logs_append_only'
          AND tgrelid = 'public.admin_audit_logs'::regclass
    ) THEN
        CREATE TRIGGER admin_audit_logs_append_only
            BEFORE UPDATE OR DELETE ON public.admin_audit_logs
            FOR EACH ROW EXECUTE FUNCTION public.prevent_row_mutation();
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'admin_audit_logs_no_truncate'
          AND tgrelid = 'public.admin_audit_logs'::regclass
    ) THEN
        CREATE TRIGGER admin_audit_logs_no_truncate
            BEFORE TRUNCATE ON public.admin_audit_logs
            FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_row_mutation();
    END IF;
END $$;
