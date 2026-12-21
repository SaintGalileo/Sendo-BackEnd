-- Additive only. Order stage timestamps and a per-order push notification log.

CREATE TABLE IF NOT EXISTS public.order_status_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    from_status text,
    to_status text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_status_events_order_idx
    ON public.order_status_events (order_id, created_at);
ALTER TABLE public.order_status_events ENABLE ROW LEVEL SECURITY;

-- Records every status change, whichever app or admin screen made it.
-- It must never block an order update, so any failure is swallowed.
CREATE OR REPLACE FUNCTION public.log_order_status_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
        INSERT INTO public.order_status_events (order_id, from_status, to_status)
        VALUES (
            NEW.id,
            CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.status::text END,
            NEW.status::text
        );
    END IF;
    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    RETURN NEW;
END;
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'orders_log_status_event' AND tgrelid = 'public.orders'::regclass
    ) THEN
        CREATE TRIGGER orders_log_status_event
            AFTER INSERT OR UPDATE OF status ON public.orders
            FOR EACH ROW EXECUTE FUNCTION public.log_order_status_event();
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.order_notification_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
    recipient_type text NOT NULL,
    recipient_id text,
    title text,
    body text,
    status text NOT NULL CHECK (status IN ('sent', 'failed')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_notification_logs_order_idx
    ON public.order_notification_logs (order_id, created_at);
ALTER TABLE public.order_notification_logs ENABLE ROW LEVEL SECURITY;
