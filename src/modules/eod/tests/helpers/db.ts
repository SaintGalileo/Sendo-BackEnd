/**
 * Test harness: a real PostgreSQL (PGlite, open source, WASM build of Postgres) with the
 * EOD migrations applied from supabase/migrations, plus a minimal Supabase-like fixture.
 *
 * Role switching mirrors PostgREST: a request runs as `authenticated` (or `anon`) with
 * request.jwt.claims set, and auth.uid() reads the `sub` claim, as in Supabase.
 *
 * Fixture notes:
 *   - public.users / merchants / orders are minimal stand-ins for the production tables.
 *   - Default privileges mirror Supabase (new public tables are granted to anon and
 *     authenticated unless revoked), so the migrations' REVOKE statements are really tested.
 *   - Setup statements run as the database owner. SECURITY DEFINER functions also run as the
 *     owner, which matches Supabase's postgres role. Client requests always run as anon or
 *     authenticated, so their RLS is enforced.
 */
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { TEST_TODAY } from './time';

export const MIGRATIONS_DIR = path.resolve(process.cwd(), 'supabase', 'migrations');
const EOD_MIGRATION_PATTERN = /^\d{12}_eod_[a-z_]+\.sql$/;

export const USERS = {
  gm: '00000000-0000-4000-8000-000000000001',
  uyo: '00000000-0000-4000-8000-000000000002',
  calabar: '00000000-0000-4000-8000-000000000003',
  engineer: '00000000-0000-4000-8000-000000000004',
  outsider: '00000000-0000-4000-8000-000000000005',
  inactiveCalabar: '00000000-0000-4000-8000-000000000006',
  ceo: '00000000-0000-4000-8000-000000000007',
} as const;

export type UserKey = keyof typeof USERS;

const FIXTURE_SQL = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE SCHEMA auth;

CREATE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;

CREATE TABLE public.users (
  id UUID PRIMARY KEY,
  email TEXT,
  first_name TEXT,
  is_admin BOOLEAN NOT NULL DEFAULT false,
  is_super_admin BOOLEAN NOT NULL DEFAULT false
);
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

CREATE TABLE public.merchants (
  id UUID PRIMARY KEY,
  city TEXT
);

CREATE TYPE public.order_status AS ENUM ('pending', 'delivered', 'cancelled');

CREATE TABLE public.orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES public.merchants(id),
  status public.order_status NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

-- Mirror Supabase: new public objects are fully granted to anon/authenticated by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
`;

const ROSTER_SQL = `
INSERT INTO public.users (id, email, first_name, is_admin, is_super_admin) VALUES
  ('${USERS.gm}', 'enwonontuk20@gmail.com', 'Emperor', true, true),
  ('${USERS.uyo}', 'uyo@example.test', 'Uyo Admin', true, false),
  ('${USERS.calabar}', 'calabar@example.test', 'Calabar Admin', true, false),
  -- The Engineer is a super admin (for the admin console) but must NOT get GM access.
  ('${USERS.engineer}', 'engineer@example.test', 'Engineer', true, true),
  ('${USERS.outsider}', 'outsider@example.test', 'Outsider', true, false),
  ('${USERS.inactiveCalabar}', 'inactive@example.test', 'Inactive', true, false),
  -- The CEO and CTO are super admins with no roster entry: full read access, no writes.
  ('${USERS.ceo}', 'ceo@example.test', 'CEO', true, true);

INSERT INTO public.team_members (user_id, pulse_role, city, display_name, active) VALUES
  ('${USERS.uyo}', 'city_admin', 'Uyo', 'City Admin, Uyo', true),
  ('${USERS.calabar}', 'city_admin', 'Calabar', 'City Admin, Calabar', true),
  ('${USERS.engineer}', 'engineer', NULL, 'Engineer', true),
  ('${USERS.inactiveCalabar}', 'city_admin', 'Calabar', 'Inactive, Calabar', false);
`;

export function eodMigrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => EOD_MIGRATION_PATTERN.test(file))
    .sort();
}

export async function listPublicTables(db: PGlite): Promise<string[]> {
  const res = await db.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );
  return res.rows.map((r) => r.tablename);
}

export interface EodDatabase {
  db: PGlite;
  /** Tables created by the EOD migrations (diff of public tables before and after). */
  newTables: string[];
}

/** Overrides the database's Lagos wall clock ('YYYY-MM-DD HH:MM:SS'). Runs as the database owner. */
export async function setLagosNow(db: PGlite, timestamp: string): Promise<void> {
  await db.exec('RESET ROLE');
  await db.exec(`
    CREATE OR REPLACE FUNCTION public.eod_lagos_now() RETURNS timestamp
    LANGUAGE sql STABLE SET search_path = pg_catalog
    AS $$ SELECT TIMESTAMP '${timestamp}' $$;
  `);
}

/** Overrides the database's Lagos "today". Runs as the database owner. */
export async function setLagosToday(db: PGlite, date: string): Promise<void> {
  await db.exec('RESET ROLE');
  await db.exec(`
    CREATE OR REPLACE FUNCTION public.eod_lagos_today() RETURNS date
    LANGUAGE sql STABLE SET search_path = pg_catalog
    AS $$ SELECT DATE '${date}' $$;
  `);
}

/** Builds a fresh database with the fixture, all EOD migrations, and the test roster. */
export async function createEodDatabase(): Promise<EodDatabase> {
  const db = new PGlite();
  await db.exec(FIXTURE_SQL);
  const before = await listPublicTables(db);

  for (const file of eodMigrationFiles()) {
    await db.exec(readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  // Pin the database's Lagos "today" so window rules are deterministic (see TEST_TODAY).
  await db.exec(`
    CREATE OR REPLACE FUNCTION public.eod_lagos_today() RETURNS date
    LANGUAGE sql STABLE SET search_path = pg_catalog
    AS $$ SELECT DATE '${TEST_TODAY}' $$;
  `);
  // Pin the Lagos wall clock too (10:00, before the 21:00 marker) so the late rule is deterministic.
  await setLagosNow(db, `${TEST_TODAY} 10:00:00`);

  const after = await listPublicTables(db);
  await db.exec(ROSTER_SQL);

  return { db, newTables: after.filter((t) => !before.includes(t)) };
}

/**
 * Switches the session to a request identity. `null` means an unauthenticated request
 * with no `sub` claim (auth.uid() returns NULL).
 */
export async function asUser(
  db: PGlite,
  key: UserKey | null,
  role: 'authenticated' | 'anon' = 'authenticated',
): Promise<void> {
  await db.exec('RESET ROLE');
  const sub = key ? USERS[key] : '';
  const claims = JSON.stringify(key ? { sub, role } : { role });
  await db.query(
    `SELECT set_config('request.jwt.claims', $1, false), set_config('request.jwt.claim.sub', $2, false)`,
    [claims, sub],
  );
  await db.exec(`SET ROLE ${role}`);
}

/** Back to the database owner (used to read ground truth in assertions). */
export async function asOwner(db: PGlite): Promise<void> {
  await db.exec('RESET ROLE');
}
