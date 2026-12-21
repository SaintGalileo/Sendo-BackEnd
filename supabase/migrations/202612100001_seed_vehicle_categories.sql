-- Seed default delivery vehicle categories so courier onboarding dropdowns
-- always have active options. Safe to run multiple times.
INSERT INTO public.vehicle_categories (name, description, status, base_fee, per_km_charge)
SELECT seed.name, seed.description, true, 0, 0
FROM (
    VALUES
        ('Bike', 'Standard motorcycle / dispatch bike'),
        ('Bicycle', 'Pedal bicycle for short-range deliveries'),
        ('Car', 'Sedan / hatchback delivery car'),
        ('Van', 'Cargo van for large or bulk deliveries')
) AS seed(name, description)
WHERE NOT EXISTS (
    SELECT 1
    FROM public.vehicle_categories vc
    WHERE LOWER(TRIM(vc.name)) = LOWER(seed.name)
);
