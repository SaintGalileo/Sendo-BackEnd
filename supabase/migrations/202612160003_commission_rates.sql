-- Item prices carry a 10% customer-paid surge. Couriers keep 90% of the delivery fee
-- (Sendo's commission is 10%). Vendor settlement stays at zero in application code.

INSERT INTO public.utility (key, value)
VALUES ('product_surge_percentage', '10')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();

UPDATE public.delivery_config
SET courier_commission_percent = 90
WHERE id = 'default';
