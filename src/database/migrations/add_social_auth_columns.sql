-- Store Apple/Google provider IDs so Apple first-login name & email persist across incomplete signups
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS apple_user_id TEXT UNIQUE;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS google_user_id TEXT UNIQUE;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS auth_provider TEXT;
