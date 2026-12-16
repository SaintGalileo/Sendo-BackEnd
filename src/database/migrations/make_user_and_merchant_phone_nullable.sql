-- Allow email-only merchant/user registration before phone linking
ALTER TABLE IF EXISTS users ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE IF EXISTS merchants ALTER COLUMN phone DROP NOT NULL;
