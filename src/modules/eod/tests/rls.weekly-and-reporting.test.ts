/**
 * RLS and trigger tests for weekly_reports, the daily roll-up view and the order-count helper.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addDays, lagosToday, mondayOf } from './helpers/time';
import { asOwner, asUser, createEodDatabase, USERS } from './helpers/db';

let db: PGlite;

beforeAll(async () => {
  ({ db } = await createEodDatabase());
});

afterAll(async () => {
  await db.close();
});

// The current Monday-Sunday week: the only week a roster member may record.
const THIS_MONDAY = mondayOf(lagosToday());
const WEEK = THIS_MONDAY;
const WED = addDays(WEEK, 2);
const THU = addDays(WEEK, 3);

describe('weekly_reports: owner access', () => {
  let uyoReportId: string;

  it('City Admin creates a draft weekly report with weekly-only inputs', async () => {
    await asUser(db, 'uyo');
    const res = await db.query<{ id: string; version: number; status: string; submitted_at: string | null; city: string }>(
      `INSERT INTO public.weekly_reports
         (user_id, week_start_date, couriers_verified, social_media_post_count, social_media_links, slowed_progress)
       VALUES ($1, $2, 12, 2, ARRAY['https://www.instagram.com/p/abc123/'], 'Rain delayed visits')
       RETURNING id, version, status, submitted_at, city`,
      [USERS.uyo, WEEK],
    );
    uyoReportId = res.rows[0].id;
    expect(res.rows[0].version).toBe(1);
    expect(res.rows[0].status).toBe('draft');
    expect(res.rows[0].submitted_at).toBeNull();
    expect(res.rows[0].city).toBe('Uyo');
  });

  it('rejects a second report for the same user and week (UNIQUE)', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(`INSERT INTO public.weekly_reports (user_id, week_start_date) VALUES ($1, $2)`, [USERS.uyo, WEEK]),
    ).rejects.toThrow(/weekly_reports_user_week_key|duplicate key/);
  });

  it('uses the version token for optimistic concurrency (stale writes update zero rows)', async () => {
    await asUser(db, 'uyo');
    const first = await db.query<{ version: number }>(
      `UPDATE public.weekly_reports SET tried_worked_failed = 'Door-to-door worked'
       WHERE id = $1 AND version = 1 RETURNING version`,
      [uyoReportId],
    );
    expect(first.affectedRows).toBe(1);
    expect(first.rows[0].version).toBe(2);

    const stale = await db.query(
      `UPDATE public.weekly_reports SET tried_worked_failed = 'Overwrite attempt'
       WHERE id = $1 AND version = 1`,
      [uyoReportId],
    );
    expect(stale.affectedRows).toBe(0);
  });

  it('submission stamps submitted_at, and moving back to draft clears it', async () => {
    await asUser(db, 'uyo');
    const submit = await db.query<{ status: string; submitted_at: string | null }>(
      `UPDATE public.weekly_reports SET status = 'submitted' WHERE id = $1 RETURNING status, submitted_at`,
      [uyoReportId],
    );
    expect(submit.rows[0].status).toBe('submitted');
    expect(submit.rows[0].submitted_at).not.toBeNull();

    const back = await db.query<{ submitted_at: string | null }>(
      `UPDATE public.weekly_reports SET status = 'draft' WHERE id = $1 RETURNING submitted_at`,
      [uyoReportId],
    );
    expect(back.rows[0].submitted_at).toBeNull();
  });

  it('protects the owner and week columns', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(`UPDATE public.weekly_reports SET user_id = $1 WHERE id = $2`, [USERS.calabar, uyoReportId]),
    ).rejects.toThrow(/Protected column/);
    await expect(
      db.query(`UPDATE public.weekly_reports SET week_start_date = $1 WHERE id = $2`, [addDays(WEEK, -7), uyoReportId]),
    ).rejects.toThrow(/Protected column/);
  });

  it('rejects a week start that is not a Monday', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(`INSERT INTO public.weekly_reports (user_id, week_start_date) VALUES ($1, $2)`, [USERS.uyo, WED]),
    ).rejects.toThrow(/must start on a Monday/);
  });

  it('rejects a week in the future', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(`INSERT INTO public.weekly_reports (user_id, week_start_date) VALUES ($1, $2)`, [
        USERS.uyo,
        addDays(THIS_MONDAY, 7),
      ]),
    ).rejects.toThrow(/future week/);
  });

  it('rejects City Admin fields on an Engineer report (role shape)', async () => {
    await asUser(db, 'engineer');
    await expect(
      db.query(
        `INSERT INTO public.weekly_reports (user_id, week_start_date, task_status, couriers_verified)
         VALUES ($1, $2, '[]'::jsonb, 4)`,
        [USERS.engineer, WEEK],
      ),
    ).rejects.toThrow(/weekly_reports_role_shape/);
  });

  it('Engineer creates a weekly walkthrough with task status, blockers and priorities', async () => {
    await asUser(db, 'engineer');
    const res = await db.query<{ pulse_role: string; city: string | null }>(
      `INSERT INTO public.weekly_reports
         (user_id, week_start_date, task_status, outstanding_work, blockers, next_week_priorities)
       VALUES ($1, $2, '[{"title":"Payout reconciliation","status":"in_progress"}]'::jsonb, 'Refund export', 'None', 'Ship exports')
       RETURNING pulse_role, city`,
      [USERS.engineer, WEEK],
    );
    expect(res.rows[0].pulse_role).toBe('engineer');
    expect(res.rows[0].city).toBeNull();
  });

  it('City Admins cannot read or update each other reports; the GM reads all', async () => {
    await asUser(db, 'calabar');
    const seen = await db.query(`SELECT id FROM public.weekly_reports WHERE id = $1`, [uyoReportId]);
    expect(seen.rows).toHaveLength(0);

    const edit = await db.query(
      `UPDATE public.weekly_reports SET slowed_progress = 'x' WHERE id = $1`,
      [uyoReportId],
    );
    expect(edit.affectedRows).toBe(0);

    await asUser(db, 'gm');
    const gm = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.weekly_reports`);
    expect(gm.rows[0].n).toBe(2);
  });

  it('an unauthenticated request cannot read reports', async () => {
    await asUser(db, null, 'anon');
    await expect(db.query(`SELECT id FROM public.weekly_reports`)).rejects.toThrow(/permission denied/);
  });
});

describe('eod_pulse_week_rollups and eod_orders_completed', () => {
  it('seeds daily pulses for the reporting week', async () => {
    // A roster member records only today, so the earlier days of this week are entered by the GM (a late entry).
    await asUser(db, 'gm');
    await db.query(
      `INSERT INTO public.daily_pulses (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
       VALUES ($1, $2, 3, 1, 4, 0, 'None'), ($1, $3, 4, 2, 5, 1, 'None')`,
      [USERS.uyo, WEEK, WED],
    );
    await db.query(
      `INSERT INTO public.daily_pulses (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
       VALUES ($1, $2, 10, 0, 0, 0, 'None')`,
      [USERS.calabar, WEEK],
    );
    await db.query(
      `INSERT INTO public.daily_pulses (user_id, report_date, worked_on, challenges)
       VALUES ($1, $2, 'Payout export', 'None')`,
      [USERS.engineer, WEEK],
    );
  });

  it('rolls up Monday to Saturday totals for a City Admin, counting only submitted days', async () => {
    await asUser(db, 'uyo');
    const res = await db.query<{
      submitted_days: number;
      merchants_contacted: number;
      merchants_signed_up: number;
      couriers_contacted: number;
      couriers_recruited: number;
    }>(
      `SELECT submitted_days, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited
       FROM public.eod_pulse_week_rollups WHERE user_id = $1 AND week_start_date = $2`,
      [USERS.uyo, WEEK],
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toEqual({
      submitted_days: 2,
      merchants_contacted: 7,
      merchants_signed_up: 3,
      couriers_contacted: 9,
      couriers_recruited: 1,
    });
  });

  it('a missing day produces no roll-up contribution (not a zero submission)', async () => {
    await asUser(db, 'uyo');
    const res = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.daily_pulses WHERE user_id = $1 AND report_date = $2`,
      [USERS.uyo, THU],
    );
    expect(res.rows[0].n).toBe(0);
    const rollup = await db.query<{ submitted_days: number }>(
      `SELECT submitted_days FROM public.eod_pulse_week_rollups WHERE user_id = $1 AND week_start_date = $2`,
      [USERS.uyo, WEEK],
    );
    expect(rollup.rows[0].submitted_days).toBe(2);
  });

  it('recalculates the roll-up after a daily entry is edited (no stale totals)', async () => {
    await asUser(db, 'uyo');
    await db.query(`UPDATE public.daily_pulses SET merchants_contacted = 10 WHERE user_id = $1 AND report_date = $2`, [
      USERS.uyo,
      WED,
    ]);
    const res = await db.query<{ merchants_contacted: number }>(
      `SELECT merchants_contacted FROM public.eod_pulse_week_rollups WHERE user_id = $1 AND week_start_date = $2`,
      [USERS.uyo, WEEK],
    );
    expect(res.rows[0].merchants_contacted).toBe(13);
  });

  it('City Admin sees only their own roll-up; the GM sees every team roll-up for the week', async () => {
    await asUser(db, 'uyo');
    const own = await db.query<{ user_id: string }>(
      `SELECT user_id FROM public.eod_pulse_week_rollups WHERE week_start_date = $1`,
      [WEEK],
    );
    expect(own.rows.map((r) => r.user_id)).toEqual([USERS.uyo]);

    await asUser(db, 'gm');
    const gm = await db.query<{ user_id: string }>(
      `SELECT user_id FROM public.eod_pulse_week_rollups WHERE week_start_date = $1 ORDER BY user_id`,
      [WEEK],
    );
    expect(gm.rows.map((r) => r.user_id).sort()).toEqual(
      [USERS.uyo, USERS.calabar, USERS.engineer].sort(),
    );
  });

  it('the Engineer roll-up counts the week entries as engineer_entries', async () => {
    await asUser(db, 'engineer');
    const res = await db.query<{ engineer_entries: number; merchants_contacted: number | null }>(
      `SELECT engineer_entries, merchants_contacted FROM public.eod_pulse_week_rollups
       WHERE user_id = $1 AND week_start_date = $2`,
      [USERS.engineer, WEEK],
    );
    expect(res.rows[0].engineer_entries).toBe(1);
    expect(res.rows[0].merchants_contacted).toBeNull();
  });
});

describe('weekly_reports: a finished week is locked to the GM', () => {
  const LAST_WEEK = addDays(THIS_MONDAY, -7);

  it('the GM records a late report for a City Admin', async () => {
    await asUser(db, 'gm');
    const res = await db.query<{ id: string }>(
      `INSERT INTO public.weekly_reports (user_id, week_start_date, couriers_verified) VALUES ($1, $2, 7) RETURNING id`,
      [USERS.uyo, LAST_WEEK],
    );
    expect(res.rows).toHaveLength(1);
  });

  it('a City Admin cannot change that week once it is over', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(`UPDATE public.weekly_reports SET slowed_progress = 'Too late' WHERE user_id = $1 AND week_start_date = $2`, [
        USERS.uyo,
        LAST_WEEK,
      ]),
    ).rejects.toThrow(/This week is over/);
  });

  it('an Engineer cannot start a report for a finished week', async () => {
    await asUser(db, 'engineer');
    await expect(
      db.query(`INSERT INTO public.weekly_reports (user_id, week_start_date) VALUES ($1, $2)`, [USERS.engineer, LAST_WEEK]),
    ).rejects.toThrow(/This week is over/);
  });

  it('the GM still corrects that week', async () => {
    await asUser(db, 'gm');
    const edit = await db.query(
      `UPDATE public.weekly_reports SET slowed_progress = 'Corrected by GM' WHERE user_id = $1 AND week_start_date = $2`,
      [USERS.uyo, LAST_WEEK],
    );
    expect(edit.affectedRows).toBe(1);
  });
});

describe('eod_orders_completed: Africa/Lagos boundaries and access', () => {
  const RANGE_FROM = '2026-11-23'; // Monday
  const RANGE_TO = '2026-11-28'; // Saturday

  beforeAll(async () => {
    await asOwner(db);
    await db.exec(`
      INSERT INTO public.merchants (id, city) VALUES
        ('10000000-0000-4000-8000-000000000001', 'Uyo'),
        ('10000000-0000-4000-8000-000000000002', 'Calabar'),
        ('10000000-0000-4000-8000-000000000003', ' uyo ');
      INSERT INTO public.orders (merchant_id, status, created_at) VALUES
        -- Sunday 23:30 Lagos: before the range (excluded)
        ('10000000-0000-4000-8000-000000000001', 'delivered', '2026-11-22T22:30:00Z'),
        -- Monday 00:30 Lagos: first moment of the range (included)
        ('10000000-0000-4000-8000-000000000001', 'delivered', '2026-11-22T23:30:00Z'),
        -- Saturday 23:30 Lagos: last moment of the range (included)
        ('10000000-0000-4000-8000-000000000001', 'delivered', '2026-11-28T22:30:00Z'),
        -- Sunday 00:30 Lagos: after the range (excluded)
        ('10000000-0000-4000-8000-000000000001', 'delivered', '2026-11-28T23:30:00Z'),
        -- Not delivered (excluded)
        ('10000000-0000-4000-8000-000000000001', 'pending', '2026-11-25T10:00:00Z'),
        -- Calabar merchant
        ('10000000-0000-4000-8000-000000000002', 'delivered', '2026-11-25T10:00:00Z'),
        -- Uyo merchant with padded/mixed-case city text (included)
        ('10000000-0000-4000-8000-000000000003', 'delivered', '2026-11-26T10:00:00Z');
    `);
  });

  it('the GM counts delivered orders for a city using Lagos calendar days', async () => {
    await asUser(db, 'gm');
    const res = await db.query<{ n: number }>(`SELECT public.eod_orders_completed('Uyo', $1, $2) AS n`, [
      RANGE_FROM,
      RANGE_TO,
    ]);
    expect(res.rows[0].n).toBe(3);
  });

  it('a City Admin counts their own city only', async () => {
    await asUser(db, 'uyo');
    const own = await db.query<{ n: number }>(`SELECT public.eod_orders_completed('Uyo', $1, $2) AS n`, [
      RANGE_FROM,
      RANGE_TO,
    ]);
    expect(own.rows[0].n).toBe(3);

    await expect(
      db.query(`SELECT public.eod_orders_completed('Calabar', $1, $2)`, [RANGE_FROM, RANGE_TO]),
    ).rejects.toThrow(/Not allowed/);
  });

  it('a City Admin in another city is denied, and so is a non-roster admin', async () => {
    await asUser(db, 'calabar');
    await expect(
      db.query(`SELECT public.eod_orders_completed('Uyo', $1, $2)`, [RANGE_FROM, RANGE_TO]),
    ).rejects.toThrow(/Not allowed/);

    await asUser(db, 'outsider');
    await expect(
      db.query(`SELECT public.eod_orders_completed('Calabar', $1, $2)`, [RANGE_FROM, RANGE_TO]),
    ).rejects.toThrow(/Not allowed/);
  });

  it('rejects unknown cities and anonymous callers', async () => {
    await asUser(db, 'gm');
    await expect(
      db.query(`SELECT public.eod_orders_completed('Lagos', $1, $2)`, [RANGE_FROM, RANGE_TO]),
    ).rejects.toThrow(/Unknown city/);

    await asUser(db, null, 'anon');
    await expect(
      db.query(`SELECT public.eod_orders_completed('Uyo', $1, $2)`, [RANGE_FROM, RANGE_TO]),
    ).rejects.toThrow(/permission denied/);
  });
});
