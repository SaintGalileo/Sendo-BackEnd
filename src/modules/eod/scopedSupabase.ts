/**
 * User-scoped Supabase client for the EOD module.
 *
 * The backend verifies the existing admin session JWT (the request's identity). It then mints a
 * short-lived token whose `sub` is that user's id and whose role is `authenticated`, and sends it
 * to PostgREST. PostgREST sets request.jwt.claims, so auth.uid() is the caller and every row
 * decision happens in Postgres RLS. The client never uses the service-role key.
 *
 * Tokens are signed with the ES256 private key when SUPABASE_JWT_PRIVATE_KEY is set (preferred),
 * otherwise with the legacy SUPABASE_JWT_SECRET. Both values are server-only, never sent to a browser.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import jwt from 'jsonwebtoken';

dotenv.config();

/** Long enough to cover one request, short enough that a leaked token is nearly useless. */
export const SCOPED_TOKEN_TTL_SECONDS = 60;

export class EodConfigError extends Error {}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new EodConfigError(`${name} is not configured`);
  }
  return value;
}

/**
 * Signing mode, chosen by configuration:
 *   - Preferred: SUPABASE_JWT_PRIVATE_KEY (an ES256 private key PEM, server-only) plus
 *     SUPABASE_JWT_KID (must match the kid of the key imported in the Supabase dashboard).
 *     Supabase verifies the token with its published public key, so no shared secret exists.
 *   - Legacy, transitional: SUPABASE_JWT_SECRET (HS256). Used only while the private key is
 *     not set. Remove it once the ES256 key is rotated in and confirmed.
 */
function signingKeyPem(raw: string): string {
  // Hosting dashboards often store multi-line PEM as one line with literal "\n" sequences.
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

export function mintUserScopedToken(userId: string, nowSeconds: number = Math.floor(Date.now() / 1000)): string {
  const payload = {
    sub: userId,
    role: 'authenticated',
    aud: 'authenticated',
    iat: nowSeconds,
    exp: nowSeconds + SCOPED_TOKEN_TTL_SECONDS,
  };

  const privateKey = process.env.SUPABASE_JWT_PRIVATE_KEY?.trim();
  if (privateKey) {
    const kid = requiredEnv('SUPABASE_JWT_KID');
    return jwt.sign(payload, signingKeyPem(privateKey), { algorithm: 'ES256', keyid: kid });
  }

  return jwt.sign(payload, requiredEnv('SUPABASE_JWT_SECRET'), { algorithm: 'HS256' });
}

export function createUserScopedClient(userId: string): SupabaseClient {
  const url = requiredEnv('SUPABASE_URL');
  const anonKey = requiredEnv('SUPABASE_ANON_KEY');
  const token = mintUserScopedToken(userId);
  return createClient(url, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
