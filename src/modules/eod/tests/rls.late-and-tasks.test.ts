/**
 * Late label (migration 0013) and the weekly reflection and task rules.
 *
 * The 8:00 PM cutoff is a marker, not a lock. A first submission after 21:00 Lagos on the day (or
 * Sunday for the weekly report) is accepted and labelled submitted_late. Only the database sets the
 * label: it is stamped on the first submission, never changed by later edits, never set for the GM,
 * and a client cannot write it.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addDays, lagosToday, mondayOf } from './helpers/time';
import { asOwner, asUser, createEodDatabase, setLagosNow, setLagosToday, USERS } from './helpers/db';

let db: PGlite;

beforeAll(async () => {
  ({ db } = await createEodDatabase());
});

afterAll(async () => {
  await db.close();
});

const TODAY = lagosToday(); // a Wednesday
const YESTERDAY = addDays(TODAY, -1);

async function insertAdminPulse(user: 'uyo' | 'calabar', date: string) {
  return db.query<{ submitted_late: boolean }>(
    `INSERT INTO public.daily_pulses
       (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
     VALUES ($1, $2, 3, 1, 2, 1, 'None')
     RETURNING submitted_late`,
    [USERS[user], date],
  );
}

describe('daily pulse: the late label', () => {
  it('is false for a first submission before 21:00, including the 20:00 to 21:00 range', async () => {
    await setLagosNow(db, `${TODAY} 20:30:00`);
    await asUser(db, 'uyo');
    const res = await insertAdminPulse('uyo', TODAY);
    expect(res.rows[0].submitted_late).toBe(false);
  });

  it('is false at exactly 21:00:00 and true after it', async () => {
    await setLagosNow(db, `${TODAY} 21:00:00`);
    await asUser(db, 'engineer');
    const onTime = await db.query<{ submitted_late: boolean }>(
      `INSERT INTO public.daily_pulses (user_id, report_date, worked_on, challenges)
       VALUES ($1, $2, 'Checkout fix', 'None') RETURNING submitted_late`,
      [USERS.engineer, TODAY],
    );
    expect(onTime.rows[0].submitted_late).toBe(false);

    await setLagosNow(db, `${TODAY} 21:00:01`);
    await asUser(db, 'calabar');
    const late = await insertAdminPulse('calabar', TODAY);
    expect(late.rows[0].submitted_late).toBe(true);
  });

  it('keeps the label unchanged on later edits, whenever they are made', async () => {
    await setLagosNow(db, `${TODAY} 23:30:00`);
    await asUser(db, 'uyo');
    const onTimeEdit = await db.query<{ submitted_late: boolean }>(
      `UPDATE public.daily_pulses SET merchants_contacted = 9 WHERE user_id = $1 AND report_date = $2 RETURNING submitted_late`,
      [USERS.uyo, TODAY],
    );
    expect(onTimeEdit.rows[0].submitted_late).toBe(false);

    await setLagosNow(db, `${TODAY} 21:30:00`);
    await asUser(db, 'calabar');
    const lateEdit = await db.query<{ submitted_late: boolean }>(
      `UPDATE public.daily_pulses SET merchants_contacted = 8 WHERE user_id = $1 AND report_date = $2 RETURNING submitted_late`,
      [USERS.calabar, TODAY],
    );
    expect(lateEdit.rows[0].submitted_late).toBe(true);
  });

  it('cannot be written by a client, on insert or update', async () => {
    await asUser(db, 'calabar');
    const flip = await db.query<{ submitted_late: boolean }>(
      `UPDATE public.daily_pulses SET submitted_late = false WHERE user_id = $1 AND report_date = $2 RETURNING submitted_late`,
      [USERS.calabar, TODAY],
    );
    expect(flip.rows[0].submitted_late).toBe(true);

    await setLagosNow(db, `${TODAY} 22:00:00`);
    await asUser(db, 'uyo');
    await expect(
      db.query(
        `INSERT INTO public.daily_pulses
           (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced, submitted_late)
         VALUES ($1, $2, 1, 1, 1, 1, 'None', false)`,
        [USERS.uyo, YESTERDAY],
      ),
    ).rejects.toThrow(/This day is over/);
    const stillOnTime = await db.query<{ submitted_late: boolean }>(
      `SELECT submitted_late FROM public.daily_pulses WHERE user_id = $1 AND report_date = $2`,
      [USERS.uyo, TODAY],
    );
    expect(stillOnTime.rows[0].submitted_late).toBe(false);
  });

  it('is never set for an entry made by the GM, even after 21:00', async () => {
    await setLagosNow(db, `${TODAY} 22:30:00`);
    await asUser(db, 'gm');
    const res = await db.query<{ submitted_late: boolean }>(
      `INSERT INTO public.daily_pulses
         (user_id, report_date, merchants_contacted, merchants_signed_up, couriers_contacted, couriers_recruited, issues_faced)
       VALUES ($1, $2, 4, 2, 2, 2, 'None') RETURNING submitted_late`,
      [USERS.uyo, YESTERDAY],
    );
    expect(res.rows[0].submitted_late).toBe(false);
  });

  it('only the one genuinely late submission carries the label', async () => {
    await asOwner(db);
    const res = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.daily_pulses WHERE submitted_late`);
    expect(res.rows[0].n).toBe(1);
  });
});

describe('weekly report: the late label, reflection fields and task rules', () => {
  const SUNDAY_WEEK = mondayOf(TODAY);
  const SUNDAY = addDays(SUNDAY_WEEK, 6);
  const PREVIOUS_WEEK = addDays(SUNDAY_WEEK, -7);

  it('is false when first submitted on Sunday before 21:00', async () => {
    await setLagosToday(db, SUNDAY);
    await setLagosNow(db, `${SUNDAY} 20:30:00`);
    await asUser(db, 'engineer');
    const res = await db.query<{ submitted_late: boolean; status: string }>(
      `INSERT INTO public.weekly_reports (user_id, week_start_date, status, task_status)
       VALUES ($1, $2, 'submitted', '[{"title":"Exports","status":"done"}]'::jsonb)
       RETURNING submitted_late, status`,
      [USERS.engineer, SUNDAY_WEEK],
    );
    expect(res.rows[0].status).toBe('submitted');
    expect(res.rows[0].submitted_late).toBe(false);
  });

  it('is true when first submitted after Sunday 21:00, including a draft submitted later', async () => {
    await setLagosNow(db, `${SUNDAY} 21:30:00`);
    await asUser(db, 'uyo');
    const direct = await db.query<{ submitted_late: boolean }>(
      `INSERT INTO public.weekly_reports (user_id, week_start_date, status)
       VALUES ($1, $2, 'submitted') RETURNING submitted_late`,
      [USERS.uyo, SUNDAY_WEEK],
    );
    expect(direct.rows[0].submitted_late).toBe(true);

    await setLagosNow(db, `${SUNDAY} 19:00:00`);
    await asUser(db, 'calabar');
    const draft = await db.query<{ submitted_late: boolean; id: string }>(
      `INSERT INTO public.weekly_reports (user_id, week_start_date) VALUES ($1, $2) RETURNING submitted_late, id`,
      [USERS.calabar, SUNDAY_WEEK],
    );
    expect(draft.rows[0].submitted_late).toBe(false);

    await setLagosNow(db, `${SUNDAY} 22:00:00`);
    const submitted = await db.query<{ submitted_late: boolean }>(
      `UPDATE public.weekly_reports SET status = 'submitted' WHERE id = $1 RETURNING submitted_late`,
      [draft.rows[0].id],
    );
    expect(submitted.rows[0].submitted_late).toBe(true);
  });

  it('keeps the weekly label on later edits and refuses a client that tries to change it', async () => {
    await setLagosNow(db, `${SUNDAY} 22:30:00`);
    await asUser(db, 'engineer');
    const edit = await db.query<{ submitted_late: boolean }>(
      `UPDATE public.weekly_reports SET next_week_priorities = 'Ship payouts' WHERE user_id = $1 AND week_start_date = $2 RETURNING submitted_late`,
      [USERS.engineer, SUNDAY_WEEK],
    );
    expect(edit.rows[0].submitted_late).toBe(false);

    await asUser(db, 'uyo');
    const forge = await db.query<{ submitted_late: boolean }>(
      `UPDATE public.weekly_reports SET submitted_late = false WHERE user_id = $1 AND week_start_date = $2 RETURNING submitted_late`,
      [USERS.uyo, SUNDAY_WEEK],
    );
    expect(forge.rows[0].submitted_late).toBe(true);
  });

  it('is never set for a report submitted by the GM', async () => {
    await setLagosNow(db, `${SUNDAY} 23:00:00`);
    await asUser(db, 'gm');
    const res = await db.query<{ submitted_late: boolean }>(
      `INSERT INTO public.weekly_reports (user_id, week_start_date, status)
       VALUES ($1, $2, 'submitted') RETURNING submitted_late`,
      [USERS.uyo, PREVIOUS_WEEK],
    );
    expect(res.rows[0].submitted_late).toBe(false);
  });

  it('stores the four reflections and the weekly issues for a City Admin', async () => {
    await setLagosNow(db, `${SUNDAY} 19:00:00`);
    await asUser(db, 'uyo');
    const res = await db.query<{ what_i_tried: string; what_worked: string; what_did_not_work: string; weekly_issues: unknown }>(
      `UPDATE public.weekly_reports
          SET what_i_tried = 'Door to door', what_worked = 'Referrals', what_did_not_work = 'Flyers',
              slowed_progress = 'Power cuts',
              weekly_issues = '[{"text":"Network down","recurring":true},{"text":"Late rider","recurring":false}]'::jsonb
        WHERE user_id = $1 AND week_start_date = $2
        RETURNING what_i_tried, what_worked, what_did_not_work, weekly_issues`,
      [USERS.uyo, SUNDAY_WEEK],
    );
    expect(res.rows[0].what_i_tried).toBe('Door to door');
    expect(res.rows[0].what_did_not_work).toBe('Flyers');
    expect(res.rows[0].weekly_issues).toEqual([
      { text: 'Network down', recurring: true },
      { text: 'Late rider', recurring: false },
    ]);
  });

  it('rejects malformed weekly issues, over-long reflections and City Admin fields on the Engineer', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(`UPDATE public.weekly_reports SET weekly_issues = '{"text":"x"}'::jsonb WHERE user_id = $1 AND week_start_date = $2`, [
        USERS.uyo,
        SUNDAY_WEEK,
      ]),
    ).rejects.toThrow(/weekly_reports_issues_shape/);
    await expect(
      db.query(`UPDATE public.weekly_reports SET what_worked = $3 WHERE user_id = $1 AND week_start_date = $2`, [
        USERS.uyo,
        SUNDAY_WEEK,
        'x'.repeat(4001),
      ]),
    ).rejects.toThrow(/weekly_reports_reflection_length/);

    await asUser(db, 'engineer');
    await expect(
      db.query(`UPDATE public.weekly_reports SET what_worked = 'Nope' WHERE user_id = $1 AND week_start_date = $2`, [
        USERS.engineer,
        SUNDAY_WEEK,
      ]),
    ).rejects.toThrow(/weekly_reports_role_shape/);
    await expect(
      db.query(
        `UPDATE public.weekly_reports SET weekly_issues = '[{"text":"x","recurring":false}]'::jsonb WHERE user_id = $1 AND week_start_date = $2`,
        [USERS.engineer, SUNDAY_WEEK],
      ),
    ).rejects.toThrow(/weekly_reports_role_shape/);
  });

  it('accepts done, in progress and blocked tasks, and a blocked task with a reason', async () => {
    await asUser(db, 'engineer');
    const res = await db.query<{ task_status: Array<{ status: string }> }>(
      `UPDATE public.weekly_reports
          SET task_status = '[{"title":"A","status":"done"},{"title":"B","status":"in_progress"},{"title":"C","status":"blocked","note":"Waiting on the bank"}]'::jsonb
        WHERE user_id = $1 AND week_start_date = $2 RETURNING task_status`,
      [USERS.engineer, SUNDAY_WEEK],
    );
    expect(res.rows[0].task_status.map((t) => t.status)).toEqual(['done', 'in_progress', 'blocked']);
  });

  it('rejects a blocked task with no reason, and any other status', async () => {
    await asUser(db, 'engineer');
    await expect(
      db.query(
        `UPDATE public.weekly_reports SET task_status = '[{"title":"C","status":"blocked"}]'::jsonb WHERE user_id = $1 AND week_start_date = $2`,
        [USERS.engineer, SUNDAY_WEEK],
      ),
    ).rejects.toThrow(/blocked task needs a one-line reason/);
    await expect(
      db.query(
        `UPDATE public.weekly_reports SET task_status = '[{"title":"C","status":"blocked","note":"   "}]'::jsonb WHERE user_id = $1 AND week_start_date = $2`,
        [USERS.engineer, SUNDAY_WEEK],
      ),
    ).rejects.toThrow(/blocked task needs a one-line reason/);
    await expect(
      db.query(
        `UPDATE public.weekly_reports SET task_status = '[{"title":"C","status":"not_started"}]'::jsonb WHERE user_id = $1 AND week_start_date = $2`,
        [USERS.engineer, SUNDAY_WEEK],
      ),
    ).rejects.toThrow(/done, in progress or blocked/);
  });

  it('applies the blocked-needs-a-reason rule to the GM as well', async () => {
    await asUser(db, 'gm');
    await expect(
      db.query(
        `INSERT INTO public.weekly_reports (user_id, week_start_date, task_status)
         VALUES ($1, $2, '[{"title":"C","status":"blocked"}]'::jsonb)`,
        [USERS.engineer, PREVIOUS_WEEK],
      ),
    ).rejects.toThrow(/blocked task needs a one-line reason/);
  });
});
