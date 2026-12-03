import { generateKeyPairSync } from 'crypto';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EodConfigError, mintUserScopedToken, SCOPED_TOKEN_TTL_SECONDS } from '../scopedSupabase';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const KID = 'test-kid-0001';
const NOW = 1_800_000_000;

const { privateKey: PRIVATE_PEM, publicKey: PUBLIC_PEM } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const ENV_NAMES = ['SUPABASE_JWT_PRIVATE_KEY', 'SUPABASE_JWT_KID', 'SUPABASE_JWT_SECRET'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const name of ENV_NAMES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe('mintUserScopedToken: ES256 signing (preferred)', () => {
  it('signs with the private key, sets the kid header, and verifies against the public key', () => {
    process.env.SUPABASE_JWT_PRIVATE_KEY = PRIVATE_PEM;
    process.env.SUPABASE_JWT_KID = KID;

    const token = mintUserScopedToken(USER_ID, NOW);
    const header = jwt.decode(token, { complete: true })?.header;
    expect(header?.alg).toBe('ES256');
    expect(header?.kid).toBe(KID);

    const claims = jwt.verify(token, PUBLIC_PEM, { algorithms: ['ES256'] }) as jwt.JwtPayload;
    expect(claims.sub).toBe(USER_ID);
    expect(claims.role).toBe('authenticated');
    expect(claims.aud).toBe('authenticated');
    expect(claims.iat).toBe(NOW);
    expect(claims.exp).toBe(NOW + SCOPED_TOKEN_TTL_SECONDS);
  });

  it('accepts a PEM stored on one line with literal \\n sequences (hosting dashboards)', () => {
    process.env.SUPABASE_JWT_PRIVATE_KEY = PRIVATE_PEM.replace(/\n/g, '\\n');
    process.env.SUPABASE_JWT_KID = KID;

    const token = mintUserScopedToken(USER_ID, NOW);
    expect(() => jwt.verify(token, PUBLIC_PEM, { algorithms: ['ES256'] })).not.toThrow();
  });

  it('refuses to sign without a kid, so tokens can never be issued with an unidentifiable key', () => {
    process.env.SUPABASE_JWT_PRIVATE_KEY = PRIVATE_PEM;
    expect(() => mintUserScopedToken(USER_ID, NOW)).toThrow(EodConfigError);
  });

  it('a token signed by a different key is rejected by the public key', () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    process.env.SUPABASE_JWT_PRIVATE_KEY = other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    process.env.SUPABASE_JWT_KID = KID;

    const token = mintUserScopedToken(USER_ID, NOW);
    expect(() => jwt.verify(token, PUBLIC_PEM, { algorithms: ['ES256'] })).toThrow();
  });
});

describe('mintUserScopedToken: legacy HS256 fallback (transitional)', () => {
  it('uses SUPABASE_JWT_SECRET when no private key is set', () => {
    process.env.SUPABASE_JWT_SECRET = 'legacy-test-secret';

    const token = mintUserScopedToken(USER_ID, NOW);
    expect(jwt.decode(token, { complete: true })?.header.alg).toBe('HS256');
    expect((jwt.verify(token, 'legacy-test-secret') as jwt.JwtPayload).sub).toBe(USER_ID);
  });

  it('prefers the private key when both are set', () => {
    process.env.SUPABASE_JWT_SECRET = 'legacy-test-secret';
    process.env.SUPABASE_JWT_PRIVATE_KEY = PRIVATE_PEM;
    process.env.SUPABASE_JWT_KID = KID;

    const token = mintUserScopedToken(USER_ID, NOW);
    expect(jwt.decode(token, { complete: true })?.header.alg).toBe('ES256');
  });

  it('fails with a configuration error when neither key is configured', () => {
    expect(() => mintUserScopedToken(USER_ID, NOW)).toThrow(EodConfigError);
  });
});
