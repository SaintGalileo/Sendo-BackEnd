/**
 * Catalogue check: every public table created by the EOD migrations must have RLS enabled and
 * forced, at least one policy, and no privileges for anon or PUBLIC. Security-definer
 * functions must pin their search_path.
 *
 * This runs against the migrations themselves, so a new table added later without RLS
 * fails this test.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createEodDatabase } from './helpers/db';

let db: PGlite;
let newTables: string[];

beforeAll(async () => {
  ({ db, newTables } = await createEodDatabase());
});

afterAll(async () => {
  await db.close();
});

describe('EOD migrations: table catalogue', () => {
  it('creates the expected EOD tables', () => {
    expect([...newTables].sort()).toEqual([
      'daily_pulses',
      'gm_priorities',
      'gm_priority_status_events',
      'team_members',
      'weekly_reports',
    ]);
  });

  it.each([
    'daily_pulses',
    'gm_priorities',
    'gm_priority_status_events',
    'team_members',
    'weekly_reports',
  ])('%s has RLS enabled and forced, with policies, and no anon or PUBLIC access', async (table) => {
    const meta = await db.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE oid = format('public.%I', $1::text)::regclass`,
      [table],
    );
    expect(meta.rows[0].relrowsecurity).toBe(true);
    expect(meta.rows[0].relforcerowsecurity).toBe(true);

    const policies = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = $1`,
      [table],
    );
    expect(policies.rows[0].n).toBeGreaterThan(0);

    const anon = await db.query<{ privs: string }>(
      `SELECT concat_ws(',',
         CASE WHEN has_table_privilege('anon', format('public.%I', $1::text), 'SELECT') THEN 'SELECT' END,
         CASE WHEN has_table_privilege('anon', format('public.%I', $1::text), 'INSERT') THEN 'INSERT' END,
         CASE WHEN has_table_privilege('anon', format('public.%I', $1::text), 'UPDATE') THEN 'UPDATE' END,
         CASE WHEN has_table_privilege('anon', format('public.%I', $1::text), 'DELETE') THEN 'DELETE' END
       ) AS privs`,
      [table],
    );
    expect(anon.rows[0].privs).toBe('');

    const publicGrants = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
       WHERE c.oid = format('public.%I', $1::text)::regclass AND a.grantee = 0`,
      [table],
    );
    expect(publicGrants.rows[0].n).toBe(0);
  });

  it('authenticated cannot DELETE append-only EOD tables; gm_priorities allows MD deletes via RLS', async () => {
    for (const table of ['daily_pulses', 'gm_priority_status_events', 'team_members', 'weekly_reports']) {
      const res = await db.query<{ can: boolean }>(
        `SELECT has_table_privilege('authenticated', format('public.%I', $1::text), 'DELETE') AS can`,
        [table],
      );
      expect(res.rows[0].can, table).toBe(false);
    }
    const priorities = await db.query<{ can: boolean }>(
      `SELECT has_table_privilege('authenticated', 'public.gm_priorities', 'DELETE') AS can`,
    );
    expect(priorities.rows[0].can).toBe(true);
  });

  it('the EOD reporting views are not readable by anon', async () => {
    for (const view of ['eod_pulse_week_rollups']) {
      const res = await db.query<{ can: boolean }>(
        `SELECT has_table_privilege('anon', format('public.%I', $1::text), 'SELECT') AS can`,
        [view],
      );
      expect(res.rows[0].can, view).toBe(false);
    }
  });
});

describe('EOD migrations: functions', () => {
  it('security-definer functions pin their search_path', async () => {
    const res = await db.query<{ proname: string; proconfig: string[] | null }>(
      `SELECT p.proname, p.proconfig
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosecdef = true
         AND p.proname IN (
           'is_gm', 'is_active_team_member', 'current_team_city',
           'team_members_guard', 'daily_pulses_guard', 'weekly_reports_guard',
           'gm_priorities_guard', 'gm_priorities_log_status', 'eod_orders_completed'
         )`,
    );
    expect(res.rows.length).toBe(9);
    for (const row of res.rows) {
      expect(row.proconfig?.some((c) => c.startsWith('search_path=')), row.proname).toBe(true);
    }
  });

  it('anon cannot execute the identity or reporting helpers', async () => {
    for (const fn of ['public.is_gm()', 'public.is_active_team_member()', "public.eod_orders_completed('Uyo', current_date, current_date)"]) {
      const name = fn.split('(')[0];
      const res = await db.query<{ can: boolean }>(
        `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS can`,
        [name === 'public.eod_orders_completed' ? 'public.eod_orders_completed(text,date,date)' : `${name}()`],
      );
      expect(res.rows[0].can, fn).toBe(false);
    }
  });
});

