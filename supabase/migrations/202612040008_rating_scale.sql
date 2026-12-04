-- Ratings use a 1-5 star scale everywhere.
-- couriers.rating was written by the order-rating flow but the column did not exist.
-- Additive only: reviews is empty at the time of writing, so the CHECK cannot reject existing rows.

ALTER TABLE public.couriers
    ADD COLUMN IF NOT EXISTS rating NUMERIC(3, 2) NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.reviews'::regclass AND conname = 'reviews_rating_1_to_5'
    ) THEN
        ALTER TABLE public.reviews
            ADD CONSTRAINT reviews_rating_1_to_5 CHECK (rating BETWEEN 1 AND 5);
    END IF;
END $$;
