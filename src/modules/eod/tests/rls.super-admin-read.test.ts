/**
 * Full read access for every super admin, and nothing more.
 * Super admins: the GM (Emperor), the Engineer, the CEO and the CTO. The CEO here is a super admin
 * with no roster entry, which is the hardest case: read everything, write nothing.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { lagosToday, mondayOf } from './helpers/time';
import { asOwner, asUser, createEodDatabase, USERS } from './helpers/db';

// Roster members may record only today and the current week, so every seeded roster record uses them.
const TODAY = lagosToday();
const [DAY_UYO, DAY_CALABAR, DAY_ENGINEER] = [TODAY, TODAY, TODAY];
const WEEK = mondayOf(TODAY);

describe('super admin read access (EOD)', () => {
  let db: PGlite;

  beforeAll(async () => {
    ({ db } = await createEodDatabase());

    // Each roster member writes their own records, as they would in the app.
    await asUser(db, 'uyo');
    await db.query(
      `INSERT INTO public.daily_pulses (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
       VALUES ($1, $2, 1, 0, 0, 0, 'uyo issue')`,
      [USERS.uyo, DAY_UYO],
    );
    await db.query(
      `INSERT INTO public.weekly_reports (user_id, week_start_date, status, couriers_verified, slowed_progress)
       VALUES ($1, $2, 'draft', 2, 'uyo slowed')`,
      [USERS.uyo, WEEK],
    );

    await asUser(db, 'calabar');
    await db.query(
      `INSERT INTO public.daily_pulses (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
       VALUES ($1, $2, 3, 1, 0, 0, 'calabar issue')`,
      [USERS.calabar, DAY_CALABAR],
    );

    await asUser(db, 'engineer');
    await db.query(
      `INSERT INTO public.daily_pulses (user_id, report_date, worked_on, challenges)
       VALUES ($1, $2, 'built things', 'none')`,
      [USERS.engineer, DAY_ENGINEER],
    );

    await asUser(db, 'gm');
    await db.query(
      `INSERT INTO public.gm_priorities (assignee_id, title, week_start_date, deadline_at)
       VALUES ((SELECT id FROM public.team_members WHERE user_id = $1), 'Ship the pilot', $2, now() + interval '2 days')`,
      [USERS.uyo, WEEK],
    );
  });

  afterAll(async () => {
    await db.close();
  });

  it('the CEO (super admin, not on the roster) reads every pulse across cities and roles', async () => {
    await asUser(db, 'ceo');
    const res = await db.query<{ user_id: string }>(`SELECT user_id FROM public.daily_pulses ORDER BY report_date`);
    expect(res.rows.map((r) => r.user_id).sort()).toEqual([USERS.uyo, USERS.calabar, USERS.engineer].sort());
  });

  it('the CEO reads every weekly report', async () => {
    await asUser(db, 'ceo');
    const res = await db.query<{ user_id: string }>(`SELECT user_id FROM public.weekly_reports`);
    expect(res.rows.map((r) => r.user_id)).toEqual([USERS.uyo]);
  });

  it('the CEO reads the roster and GM priorities', async () => {
    await asUser(db, 'ceo');
    const team = await db.query(`SELECT user_id FROM public.team_members`);
    expect(team.rows.length).toBeGreaterThanOrEqual(3);
    const priorities = await db.query(`SELECT title FROM public.gm_priorities`);
    expect(priorities.rows.map((r) => (r as { title: string }).title)).toEqual(['Ship the pilot']);
  });

  it('the Engineer (super admin) reads City Admin pulses too', async () => {
    await asUser(db, 'engineer');
    const res = await db.query<{ user_id: string }>(`SELECT user_id FROM public.daily_pulses`);
    expect(res.rows.map((r) => r.user_id)).toContain(USERS.uyo);
    expect(res.rows.map((r) => r.user_id)).toContain(USERS.calabar);
  });

  it('the CEO reads orders completed for both cities', async () => {
    await asUser(db, 'ceo');
    for (const city of ['Uyo', 'Calabar']) {
      const res = await db.query<{ n: number }>(`SELECT public.eod_orders_completed($1, current_date, current_date) AS n`, [city]);
      expect(res.rows[0].n).toBeGreaterThanOrEqual(0);
    }
  });

  it('the CEO cannot write anyone else\'s pulse or report (zero rows, value unchanged)', async () => {
    await asUser(db, 'ceo');
    await expect(
      db.query(
        `INSERT INTO public.daily_pulses (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
         VALUES ($1, $2, 0, 0, 0, 0, 'forged')`,
        [USERS.uyo, DAY_CALABAR],
      ),
    ).rejects.toThrow(/row-level security|42501/);

    const upd = await db.query(`UPDATE public.daily_pulses SET issues_faced = 'tampered' WHERE user_id = $1 RETURNING id`, [USERS.uyo]);
    expect(upd.rows).toHaveLength(0);

    const wk = await db.query(`UPDATE public.weekly_reports SET slowed_progress = 'tampered' WHERE user_id = $1 RETURNING id`, [USERS.uyo]);
    expect(wk.rows).toHaveLength(0);

    await expect(
      db.query(
        `INSERT INTO public.gm_priorities (assignee_id, title, week_start_date, deadline_at)
         VALUES ((SELECT id FROM public.team_members WHERE user_id = $1), 'CEO-issued', $2, now() + interval '1 day')`,
        [USERS.uyo, WEEK],
      ),
    ).rejects.toThrow(/Only the GM can create priorities|row-level security/);

    await asOwner(db);
    const check = await db.query<{ issues_faced: string }>(
      `SELECT issues_faced FROM public.daily_pulses WHERE user_id = $1`,
      [USERS.uyo],
    );
    expect(check.rows[0].issues_faced).toBe('uyo issue');
  });

  it('a City Admin still reads only their own pulse (read access is for super admins only)', async () => {
    await asUser(db, 'uyo');
    const res = await db.query<{ user_id: string }>(`SELECT user_id FROM public.daily_pulses`);
    expect(res.rows.map((r) => r.user_id)).toEqual([USERS.uyo]);
  });

  it('an admin who is not a super admin reads no EOD data', async () => {
    await asUser(db, 'outsider');
    const pulses = await db.query(`SELECT 1 FROM public.daily_pulses`);
    const weekly = await db.query(`SELECT 1 FROM public.weekly_reports`);
    const priorities = await db.query(`SELECT 1 FROM public.gm_priorities`);
    expect([pulses.rows.length, weekly.rows.length, priorities.rows.length]).toEqual([0, 0, 0]);
  });
});
