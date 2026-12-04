import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

/**
 * Single source of the JWT signing secret.
 * Never falls back to a known string: an unset secret would let anyone forge admin tokens.
 * If JWT_SECRET is missing, a random per-process secret is used instead, so tokens cannot be
 * forged, but they stop validating after a restart until JWT_SECRET is set.
 */
function resolveJwtSecret(): string {
    const configured = process.env.JWT_SECRET?.trim();
    if (configured) return configured;

    if (process.env.NODE_ENV === 'test') return 'test-only-jwt-secret';

    console.error(
        '[SECURITY] JWT_SECRET is not set. Using a random per-process secret. Set JWT_SECRET in the environment.',
    );
    return crypto.randomBytes(48).toString('hex');
}

export const JWT_SECRET: string = resolveJwtSecret();
