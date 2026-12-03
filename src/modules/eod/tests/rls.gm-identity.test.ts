/**
 * GM identity: only the Emperor's account is GM, even though other accounts are super admins.
 * Covers public.is_gm() and the policies and functions that depend on it.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { asOwner, asUser, createEodDatabase, USERS } from './helpers/db';

async function isGm(db: PGlite): Promise<boolean> {
  const res = await db.query<{ ok: boolean }>(`SELECT public.is_gm() AS ok`);
  return res.rows[0].ok === true;
}

describe('is_gm(): the Emperor is GM and nobody else is, even if they are super admins', () => {
  let db: PGlite;

  beforeAll(async () => {
    ({ db } = await createEodDatabase());
  });

  afterAll(async () => {
    await db.close();
  });

  it('the Emperor (enwonontuk20@gmail.com, super admin) is GM', async () => {
    await asUser(db, 'gm');
    expect(await isGm(db)).toBe(true);
  });

  it('the Engineer is a super admin but is not GM', async () => {
    await asUser(db, 'engineer');
    expect(await isGm(db)).toBe(false);
  });

  it('a super admin can read EOD data but cannot create GM priorities (writes stay with the GM)', async () => {
    await asUser(db, 'engineer');
    await expect(
      db.query(
        `INSERT INTO public.gm_priorities (assignee_id, title, week_start_date, deadline_at)
         VALUES ($1, 'Self-issued', date_trunc('week', now())::date, now() + interval '1 day')`,
        [USERS.engineer],
      ),
    ).rejects.toThrow(/Only the GM can create priorities|row-level security/);

    // Full read access for every super admin (see rls.super-admin-read.test.ts).
    const res = await db.query<{ n: number }>(`SELECT public.eod_orders_completed('Uyo', current_date, current_date) AS n`);
    expect(res.rows[0].n).toBeGreaterThanOrEqual(0);
  });

  it('the Emperor email match ignores case', async () => {
    await asOwner(db);
    await db.exec(`UPDATE public.users SET email = 'EnwonOntuk20@GMail.com' WHERE id = '${USERS.gm}'`);
    await asUser(db, 'gm');
    expect(await isGm(db)).toBe(true);
    await asOwner(db);
    await db.exec(`UPDATE public.users SET email = 'enwonontuk20@gmail.com' WHERE id = '${USERS.gm}'`);
  });

  it('a super admin on a different email is not GM even with the Emperor-like name', async () => {
    await asOwner(db);
    await db.exec(`UPDATE public.users SET is_super_admin = true, first_name = 'Emperor' WHERE id = '${USERS.outsider}'`);
    await asUser(db, 'outsider');
    expect(await isGm(db)).toBe(false);
    await asOwner(db);
    await db.exec(`UPDATE public.users SET is_super_admin = false, first_name = 'Outsider' WHERE id = '${USERS.outsider}'`);
  });
});

describe('is_gm(): GM follows the email, not the account', () => {
  let db: PGlite;

  beforeAll(async () => {
    ({ db } = await createEodDatabase());
  });

  afterAll(async () => {
    await db.close();
  });

  it('when the Emperor email changes, the old account loses GM', async () => {
    await asOwner(db);
    await db.exec(`UPDATE public.users SET email = 'someone-else@example.test' WHERE id = '${USERS.gm}'`);
    await asUser(db, 'gm');
    expect(await isGm(db)).toBe(false);
  });
});
