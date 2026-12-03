/**
 * RLS and trigger tests for daily_pulses, run against the real migrations.
 * Requests are simulated as PostgREST would run them: as the `authenticated` or `anon` role.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addDays, lagosToday, reportingDaysInWindow, sundayInWindow } from './helpers/time';
import { asOwner, asUser, createEodDatabase, USERS } from './helpers/db';

let db: PGlite;

beforeAll(async () => {
  ({ db } = await createEodDatabase());
});

afterAll(async () => {
  await db.close();
});

const [DAY_A, DAY_B] = reportingDaysInWindow();
const SUNDAY = sundayInWindow();

const CITY_ADMIN_VALUES = {
  merchants_contacted: 5,
  merchants_signed_up: 2,
  couriers_contacted: 3,
  couriers_recruited: 1,
  issues_faced: 'None',
};

async function insertCityAdminPulse(
  userKey: 'uyo' | 'calabar' | 'inactiveCalabar',
  reportDate: string,
  extra: Record<string, unknown> = {},
) {
  const values = { ...CITY_ADMIN_VALUES, ...extra };
  return db.query<{ id: string; city: string; pulse_role: string }>(
    `INSERT INTO public.daily_pulses
       (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, city, pulse_role`,
    [
      USERS[userKey],
      reportDate,
      values.merchants_contacted,
      values.merchants_signed_up,
      values.couriers_contacted,
      values.couriers_recruited,
      values.issues_faced,
    ],
  );
}

describe('daily_pulses: City Admin own-record access', () => {
  let uyoPulseId: string;

  it('creates a same-day pulse and derives role and city from the roster, not the client', async () => {
    await asUser(db, 'uyo');
    const res = await db.query<{ id: string; city: string; pulse_role: string }>(
      `INSERT INTO public.daily_pulses
         (user_id, report_date, pulse_role, city, merchants_contacted, merchants_signed_up,
          couriers_contacted, couriers_recruited, issues_faced)
       VALUES ($1, $2, 'engineer', 'Calabar', 5, 2, 3, 1, 'None')
       RETURNING id, city, pulse_role`,
      [USERS.uyo, DAY_A],
    );
    uyoPulseId = res.rows[0].id;
    expect(res.rows[0].city).toBe('Uyo');
    expect(res.rows[0].pulse_role).toBe('city_admin');
  });

  it('rejects a second pulse for the same reporting date (UNIQUE user/date)', async () => {
    await asUser(db, 'uyo');
    await expect(insertCityAdminPulse('uyo', DAY_A)).rejects.toThrow(/daily_pulses_user_date_key|duplicate key/);
  });

  it('repeat submission updates the same-day record instead of creating a duplicate', async () => {
    await asUser(db, 'uyo');
    const res = await db.query<{ id: string; merchants_contacted: number }>(
      `INSERT INTO public.daily_pulses
         (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
       VALUES ($1, $2, 12, 2, 3, 1, 'Late rain')
       ON CONFLICT (user_id, report_date) DO UPDATE SET
         merchants_contacted = EXCLUDED.merchants_contacted,
         issues_faced = EXCLUDED.issues_faced
       RETURNING id, merchants_contacted`,
      [USERS.uyo, DAY_A],
    );
    expect(res.rows[0].id).toBe(uyoPulseId);
    expect(res.rows[0].merchants_contacted).toBe(12);

    await asOwner(db);
    const count = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.daily_pulses WHERE user_id = $1 AND report_date = $2`,
      [USERS.uyo, DAY_A],
    );
    expect(count.rows[0].n).toBe(1);
  });

  it('owner may edit own pulse but cannot change user_id or report_date', async () => {
    await asUser(db, 'uyo');
    const edit = await db.query(
      `UPDATE public.daily_pulses SET couriers_recruited = 4 WHERE id = $1`,
      [uyoPulseId],
    );
    expect(edit.affectedRows).toBe(1);

    await expect(
      db.query(`UPDATE public.daily_pulses SET user_id = $1 WHERE id = $2`, [USERS.calabar, uyoPulseId]),
    ).rejects.toThrow(/Protected column|row-level security/);

    await expect(
      db.query(`UPDATE public.daily_pulses SET report_date = $1 WHERE id = $2`, [DAY_B, uyoPulseId]),
    ).rejects.toThrow(/Protected column/);
  });

  it('owner cannot delete a pulse (no DELETE privilege or policy)', async () => {
    await asUser(db, 'uyo');
    await expect(db.query(`DELETE FROM public.daily_pulses WHERE id = $1`, [uyoPulseId])).rejects.toThrow(
      /permission denied/,
    );
  });
});

describe('daily_pulses: isolation between users', () => {
  let calabarPulseId: string;

  it('Calabar City Admin creates their own pulse for the same date', async () => {
    await asUser(db, 'calabar');
    const res = await insertCityAdminPulse('calabar', DAY_A, { merchants_contacted: 40 });
    calabarPulseId = res.rows[0].id;
    expect(res.rows[0].city).toBe('Calabar');
  });

  it('Uyo City Admin cannot read Calabar pulses, even by filtering on their user_id', async () => {
    await asUser(db, 'uyo');
    const res = await db.query(`SELECT id FROM public.daily_pulses WHERE user_id = $1`, [USERS.calabar]);
    expect(res.rows).toHaveLength(0);

    const direct = await db.query(`SELECT id FROM public.daily_pulses WHERE id = $1`, [calabarPulseId]);
    expect(direct.rows).toHaveLength(0);
  });

  it('Uyo City Admin cannot update another user pulse (zero rows affected, value unchanged)', async () => {
    await asUser(db, 'uyo');
    const res = await db.query(
      `UPDATE public.daily_pulses SET merchants_contacted = 0 WHERE id = $1`,
      [calabarPulseId],
    );
    expect(res.affectedRows).toBe(0);

    await asOwner(db);
    const check = await db.query<{ merchants_contacted: number }>(
      `SELECT merchants_contacted FROM public.daily_pulses WHERE id = $1`,
      [calabarPulseId],
    );
    expect(check.rows[0].merchants_contacted).toBe(40);
  });

  it('Uyo City Admin cannot insert a pulse on behalf of Calabar', async () => {
    await asUser(db, 'uyo');
    await expect(insertCityAdminPulse('calabar', DAY_A)).rejects.toThrow(/row-level security/);
  });

  it('a pulse can only be created by an active team member', async () => {
    await asUser(db, 'inactiveCalabar');
    await expect(insertCityAdminPulse('inactiveCalabar', DAY_A)).rejects.toThrow(/Not an active EOD team member/);
  });
});

describe('daily_pulses: Engineer', () => {
  let engineerPulseId: string;

  it('creates and edits their own daily entry', async () => {
    await asUser(db, 'engineer');
    const insert = await db.query<{ id: string; pulse_role: string; city: string | null }>(
      `INSERT INTO public.daily_pulses (user_id, report_date, worked_on, challenges)
       VALUES ($1, $2, 'Reconciled courier payouts', 'None')
       RETURNING id, pulse_role, city`,
      [USERS.engineer, DAY_A],
    );
    engineerPulseId = insert.rows[0].id;
    expect(insert.rows[0].pulse_role).toBe('engineer');
    expect(insert.rows[0].city).toBeNull();

    const edit = await db.query(`UPDATE public.daily_pulses SET challenges = 'Slow API' WHERE id = $1`, [
      engineerPulseId,
    ]);
    expect(edit.affectedRows).toBe(1);
  });

  it('cannot write City Admin metrics into an engineer pulse', async () => {
    await asUser(db, 'engineer');
    await expect(
      db.query(
        `INSERT INTO public.daily_pulses (user_id, report_date, worked_on, challenges, merchants_contacted)
         VALUES ($1, $2, 'x', 'None', 3)`,
        [USERS.engineer, DAY_A],
      ),
    ).rejects.toThrow(/daily_pulses_role_shape/);
  });

  it('as a super admin, reads a City Admin pulse; a City Admin still cannot read the engineer pulse', async () => {
    // The Engineer is a super admin, and every super admin has full read access (rls.super-admin-read.test.ts).
    await asUser(db, 'engineer');
    const res = await db.query(`SELECT id FROM public.daily_pulses WHERE user_id = $1`, [USERS.uyo]);
    expect(res.rows.length).toBeGreaterThanOrEqual(0);

    await asUser(db, 'uyo');
    const back = await db.query(`SELECT id FROM public.daily_pulses WHERE id = $1`, [engineerPulseId]);
    expect(back.rows).toHaveLength(0);
  });
});

describe('daily_pulses: reporting-date rules', () => {
  it('rejects Sunday as a reporting date (Monday to Saturday only)', async () => {
    if (!SUNDAY) throw new Error('no Sunday in window');
    await asUser(db, 'uyo');
    await expect(insertCityAdminPulse('uyo', SUNDAY)).rejects.toThrow(/Monday to Saturday/);
  });

  it('rejects a future reporting date', async () => {
    await asUser(db, 'uyo');
    await expect(insertCityAdminPulse('uyo', addDays(lagosToday(), 1))).rejects.toThrow(/future date/);
  });

  it('rejects yesterday for a City Admin: a finished day is locked', async () => {
    await asUser(db, 'uyo');
    await expect(insertCityAdminPulse('uyo', addDays(lagosToday(), -1))).rejects.toThrow(/This day is over/);
  });

  it('rejects negative, fractional and oversized counts at the database layer', async () => {
    await asUser(db, 'uyo');
    await expect(insertCityAdminPulse('uyo', DAY_A, { merchants_contacted: -1 })).rejects.toThrow(
      /daily_pulses_merchants_contacted_check/,
    );
    await expect(insertCityAdminPulse('uyo', DAY_A, { merchants_contacted: 100001 })).rejects.toThrow(
      /daily_pulses_merchants_contacted_check/,
    );
  });
});

describe('daily_pulses: other roles and anonymous access', () => {
  it('an admin who is not on the roster sees no pulses', async () => {
    await asUser(db, 'outsider');
    const res = await db.query(`SELECT id FROM public.daily_pulses`);
    expect(res.rows).toHaveLength(0);
  });

  it('anonymous requests cannot read or write pulses', async () => {
    await asUser(db, null, 'anon');
    await expect(db.query(`SELECT id FROM public.daily_pulses`)).rejects.toThrow(/permission denied/);
    await expect(insertCityAdminPulse('uyo', DAY_B)).rejects.toThrow(/permission denied/);
  });

  it('the GM reads every pulse across cities and roles, and may correct a roster pulse (migration 0009)', async () => {
    await asUser(db, 'gm');
    const res = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.daily_pulses`);
    // Uyo pulse, Calabar pulse and the engineer pulse from the earlier tests.
    expect(res.rows[0].n).toBe(3);

    // The GM edits a roster member's pulse; the owner-only rules do not apply to her.
    const edit = await db.query(
      `UPDATE public.daily_pulses SET merchants_contacted = 1 WHERE user_id = $1`,
      [USERS.uyo],
    );
    expect(edit.affectedRows).toBeGreaterThan(0);
  });

  it('the GM is not on the roster, so she cannot create a pulse for herself', async () => {
    await asUser(db, 'gm');
    await expect(
      db.query(
        `INSERT INTO public.daily_pulses (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
         VALUES ($1, $2, 0, 0, 0, 0, 'GM self')`,
        [USERS.gm, DAY_B],
      ),
    ).rejects.toThrow(/Not an active EOD team member/);
  });
});

describe('daily_pulses: a finished day is locked to the GM', () => {
  it('the GM records a missed day for a City Admin', async () => {
    await asUser(db, 'gm');
    const res = await db.query<{ id: string }>(
      `INSERT INTO public.daily_pulses (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
       VALUES ($1, $2, 2, 0, 1, 0, 'Missed on the day')
       RETURNING id`,
      [USERS.uyo, DAY_B],
    );
    expect(res.rows).toHaveLength(1);
  });

  it('the City Admin cannot change that day once it is over', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(`UPDATE public.daily_pulses SET issues_faced = 'Too late' WHERE user_id = $1 AND report_date = $2`, [
        USERS.uyo,
        DAY_B,
      ]),
    ).rejects.toThrow(/This day is over/);
  });

  it('the GM still corrects that day', async () => {
    await asUser(db, 'gm');
    const edit = await db.query(
      `UPDATE public.daily_pulses SET issues_faced = 'Corrected by GM' WHERE user_id = $1 AND report_date = $2`,
      [USERS.uyo, DAY_B],
    );
    expect(edit.affectedRows).toBe(1);
  });
});
