-- Allow email-only consumer/merchant/courier registration before phone linking
ALTER TABLE IF EXISTS users ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE IF EXISTS merchants ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE IF EXISTS couriers ALTER COLUMN phone DROP NOT NULL;
