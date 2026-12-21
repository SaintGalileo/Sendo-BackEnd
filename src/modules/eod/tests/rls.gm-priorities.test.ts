/**
 * RLS and trigger tests for gm_priorities and gm_priority_status_events.
 */
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addDays, lagosToday, mondayOf } from './helpers/time';
import { asOwner, asUser, createEodDatabase, USERS } from './helpers/db';

let db: PGlite;
const teamIds: Record<'uyo' | 'calabar' | 'engineer' | 'inactiveCalabar', string> = {
  uyo: '',
  calabar: '',
  engineer: '',
  inactiveCalabar: '',
};

const WEEK = mondayOf(lagosToday());
const DEADLINE = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

beforeAll(async () => {
  ({ db } = await createEodDatabase());
  await asOwner(db);
  const res = await db.query<{ id: string; user_id: string }>(`SELECT id, user_id FROM public.team_members`);
  for (const row of res.rows) {
    if (row.user_id === USERS.uyo) teamIds.uyo = row.id;
    if (row.user_id === USERS.calabar) teamIds.calabar = row.id;
    if (row.user_id === USERS.engineer) teamIds.engineer = row.id;
    if (row.user_id === USERS.inactiveCalabar) teamIds.inactiveCalabar = row.id;
  }
});

afterAll(async () => {
  await db.close();
});

async function createPriority(assigneeId: string, title: string, publish = false) {
  await asUser(db, 'gm');
  return db.query<{ id: string }>(
    `INSERT INTO public.gm_priorities (assignee_id, title, description, week_start_date, deadline_at, is_published)
     VALUES ($1, $2, 'Scope and definition of done', $3, $4, $5)
     RETURNING id`,
    [assigneeId, title, WEEK, DEADLINE, publish],
  );
}

describe('gm_priorities: creation and visibility', () => {
  let uyoPriorityId: string;

  it('a team member cannot create a priority', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(
        `INSERT INTO public.gm_priorities (assignee_id, title, week_start_date, deadline_at)
         VALUES ($1, 'Self-assigned', $2, $3)`,
        [teamIds.uyo, WEEK, DEADLINE],
      ),
    ).rejects.toThrow(/Only the MD can create priorities|row-level security/);
  });

  it('the MD creates an unpublished priority, recorded as created by the MD', async () => {
    const res = await createPriority(teamIds.uyo, 'Onboard 20 merchants in Uyo');
    uyoPriorityId = res.rows[0].id;

    await asOwner(db);
    const row = await db.query<{ assignee_user_id: string; created_by: string; published_at: string | null; status: string }>(
      `SELECT assignee_user_id, created_by, published_at, status FROM public.gm_priorities WHERE id = $1`,
      [uyoPriorityId],
    );
    expect(row.rows[0]).toMatchObject({
      assignee_user_id: USERS.uyo,
      created_by: USERS.gm,
      published_at: null,
      status: 'not_started',
    });
  });

  it('an unpublished priority is invisible to its assignee', async () => {
    await asUser(db, 'uyo');
    const res = await db.query(`SELECT id FROM public.gm_priorities WHERE id = $1`, [uyoPriorityId]);
    expect(res.rows).toHaveLength(0);
  });

  it('a priority with an inactive or missing assignee is rejected', async () => {
    await expect(createPriority(teamIds.inactiveCalabar, 'For an inactive member')).rejects.toThrow(
      /not an active team member/,
    );
  });

  it('publishing makes it visible to the assigned member only', async () => {
    await asUser(db, 'gm');
    const publish = await db.query<{ published_at: string | null }>(
      `UPDATE public.gm_priorities SET is_published = true WHERE id = $1 RETURNING published_at`,
      [uyoPriorityId],
    );
    expect(publish.rows[0].published_at).not.toBeNull();

    await asUser(db, 'uyo');
    const own = await db.query(`SELECT id FROM public.gm_priorities WHERE id = $1`, [uyoPriorityId]);
    expect(own.rows).toHaveLength(1);

    await asUser(db, 'calabar');
    const other = await db.query(`SELECT id FROM public.gm_priorities WHERE id = $1`, [uyoPriorityId]);
    expect(other.rows).toHaveLength(0);
  });
});

describe('gm_priorities: assignee updates', () => {
  let priorityId: string;

  beforeAll(async () => {
    const res = await createPriority(teamIds.uyo, 'Weekly courier verification target', true);
    priorityId = res.rows[0].id;
  });

  it('the assignee updates the status of their own published priority', async () => {
    await asUser(db, 'uyo');
    const res = await db.query<{ status: string }>(
      `UPDATE public.gm_priorities SET status = 'in_progress' WHERE id = $1 RETURNING status`,
      [priorityId],
    );
    expect(res.affectedRows).toBe(1);
    expect(res.rows[0].status).toBe('in_progress');
  });

  it('the assignee cannot change title, description, deadline, publication or assignee', async () => {
    await asUser(db, 'uyo');
    const attempts = [
      `UPDATE public.gm_priorities SET title = 'Changed' WHERE id = $1`,
      `UPDATE public.gm_priorities SET description = 'Changed' WHERE id = $1`,
      `UPDATE public.gm_priorities SET deadline_at = now() + interval '30 days' WHERE id = $1`,
      `UPDATE public.gm_priorities SET is_published = false WHERE id = $1`,
    ];
    for (const sql of attempts) {
      await expect(db.query(sql, [priorityId])).rejects.toThrow(/may only update the status/);
    }
    await expect(
      db.query(`UPDATE public.gm_priorities SET assignee_id = $1 WHERE id = $2`, [teamIds.calabar, priorityId]),
    ).rejects.toThrow(/may only update the status/);
  });

  it('the assignee cannot set a status outside the allowed values', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(`UPDATE public.gm_priorities SET status = 'blocked' WHERE id = $1`, [priorityId]),
    ).rejects.toThrow(/gm_priorities_status_check|check constraint/);
  });

  it('another team member cannot update the status of this priority', async () => {
    await asUser(db, 'calabar');
    const res = await db.query(`UPDATE public.gm_priorities SET status = 'done' WHERE id = $1`, [priorityId]);
    expect(res.affectedRows).toBe(0);
  });

  it('the assignee cannot delete a priority', async () => {
    await asUser(db, 'uyo');
    const res = await db.query(`DELETE FROM public.gm_priorities WHERE id = $1`, [priorityId]);
    expect(res.affectedRows).toBe(0);
  });

  it('the status change is written to the audit trail, visible to MD and assignee only', async () => {
    await asUser(db, 'gm');
    const gm = await db.query<{ from_status: string | null; to_status: string; actor_user_id: string }>(
      `SELECT from_status, to_status, actor_user_id FROM public.gm_priority_status_events
       WHERE priority_id = $1 ORDER BY created_at, id`,
      [priorityId],
    );
    expect(gm.rows.map((r) => [r.from_status, r.to_status])).toEqual([
      [null, 'not_started'],
      ['not_started', 'in_progress'],
    ]);
    expect(gm.rows[1].actor_user_id).toBe(USERS.uyo);

    await asUser(db, 'uyo');
    const own = await db.query(`SELECT id FROM public.gm_priority_status_events WHERE priority_id = $1`, [priorityId]);
    expect(own.rows).toHaveLength(2);

    await asUser(db, 'calabar');
    const other = await db.query(`SELECT id FROM public.gm_priority_status_events WHERE priority_id = $1`, [priorityId]);
    expect(other.rows).toHaveLength(0);
  });

  it('the audit trail cannot be written, changed or deleted directly', async () => {
    await asUser(db, 'uyo');
    await expect(
      db.query(
        `INSERT INTO public.gm_priority_status_events (priority_id, actor_user_id, to_status) VALUES ($1, $2, 'done')`,
        [priorityId, USERS.uyo],
      ),
    ).rejects.toThrow(/permission denied/);

    await asUser(db, 'gm');
    await expect(
      db.query(`UPDATE public.gm_priority_status_events SET to_status = 'done' WHERE priority_id = $1`, [priorityId]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      db.query(`DELETE FROM public.gm_priority_status_events WHERE priority_id = $1`, [priorityId]),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('gm_priorities: MD edits and reassignment', () => {
  let priorityId: string;

  beforeAll(async () => {
    const res = await createPriority(teamIds.calabar, 'Recruit 5 couriers in Calabar', true);
    priorityId = res.rows[0].id;
  });

  it('the MD can edit content and reassign; visibility follows the new assignee', async () => {
    await asUser(db, 'gm');
    const edit = await db.query(`UPDATE public.gm_priorities SET title = 'Recruit 8 couriers in Calabar' WHERE id = $1`, [
      priorityId,
    ]);
    expect(edit.affectedRows).toBe(1);

    const reassign = await db.query<{ assignee_user_id: string }>(
      `UPDATE public.gm_priorities SET assignee_id = $1 WHERE id = $2 RETURNING assignee_user_id`,
      [teamIds.uyo, priorityId],
    );
    expect(reassign.rows[0].assignee_user_id).toBe(USERS.uyo);

    await asUser(db, 'calabar');
    const oldAssignee = await db.query(`SELECT id FROM public.gm_priorities WHERE id = $1`, [priorityId]);
    expect(oldAssignee.rows).toHaveLength(0);
  });

  it('the MD can delete a priority; a roster member cannot', async () => {
    const created = await createPriority(teamIds.engineer, 'Throwaway weekly target', false);
    const id = created.rows[0].id;

    await asUser(db, 'engineer');
    const denied = await db.query(`DELETE FROM public.gm_priorities WHERE id = $1`, [id]);
    expect(denied.affectedRows).toBe(0);

    await asUser(db, 'gm');
    const deleted = await db.query(`DELETE FROM public.gm_priorities WHERE id = $1 RETURNING id`, [id]);
    expect(deleted.rows).toHaveLength(1);
  });

  it('anonymous requests cannot read priorities', async () => {
    await asUser(db, null, 'anon');
    await expect(db.query(`SELECT id FROM public.gm_priorities`)).rejects.toThrow(/permission denied/);
  });
});

describe('team_members roster access', () => {
  it('a team member sees only their own roster row and cannot change it', async () => {
    await asUser(db, 'uyo');
    const rows = await db.query<{ user_id: string }>(`SELECT user_id FROM public.team_members`);
    expect(rows.rows.map((r) => r.user_id)).toEqual([USERS.uyo]);

    const edit = await db.query(`UPDATE public.team_members SET display_name = 'Mine' WHERE user_id = $1`, [USERS.uyo]);
    expect(edit.affectedRows).toBe(0);

    await expect(
      db.query(
        `INSERT INTO public.team_members (user_id, pulse_role, city, display_name) VALUES ($1, 'engineer', NULL, 'x')`,
        [USERS.outsider],
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('the MD can read and update the roster', async () => {
    await asUser(db, 'gm');
    const rows = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.team_members`);
    expect(rows.rows[0].n).toBe(4);

    const edit = await db.query(
      `UPDATE public.team_members SET display_name = 'City Admin, Uyo' WHERE user_id = $1`,
      [USERS.uyo],
    );
    expect(edit.affectedRows).toBe(1);
  });

  it('roster rows may only point at existing admin accounts', async () => {
    await asOwner(db);
    await db.exec(`INSERT INTO public.users (id, email, is_admin) VALUES ('${USERS.outsider}'::uuid, 'x@example.test', false)
      ON CONFLICT (id) DO UPDATE SET is_admin = false`);
    await asUser(db, 'gm');
    await expect(
      db.query(
        `INSERT INTO public.team_members (user_id, pulse_role, city, display_name) VALUES ($1, 'engineer', NULL, 'x')`,
        [USERS.outsider],
      ),
    ).rejects.toThrow(/existing admin account|row-level security/);
    await asOwner(db);
    await db.exec(`UPDATE public.users SET is_admin = true WHERE id = '${USERS.outsider}'::uuid`);
  });
});

describe('priority date handling', () => {
  it('deadlines are stored as timestamptz and can be read back as the same instant', async () => {
    await asUser(db, 'gm');
    const res = await db.query<{ deadline_at: Date }>(
      `INSERT INTO public.gm_priorities (assignee_id, title, week_start_date, deadline_at)
       VALUES ($1, 'Deadline check', $2, $3) RETURNING deadline_at`,
      [teamIds.engineer, addDays(WEEK, 0), '2026-11-27T23:59:00+01:00'],
    );
    expect(new Date(res.rows[0].deadline_at).toISOString()).toBe('2026-11-27T22:59:00.000Z');
  });
});

describe('gm_priorities: targets become priorities when they are put in order', () => {
  let a: string;
  let b: string;
  let c: string;

  it('a new item is a plain, unranked target', async () => {
    a = (await createPriority(teamIds.calabar, 'Target A', true)).rows[0].id;
    b = (await createPriority(teamIds.calabar, 'Target B', true)).rows[0].id;
    c = (await createPriority(teamIds.calabar, 'Target C', true)).rows[0].id;
    await asOwner(db);
    const res = await db.query<{ priority_rank: number | null }>(
      `SELECT priority_rank FROM public.gm_priorities WHERE id = ANY($1::uuid[])`,
      [[a, b, c]],
    );
    expect(res.rows.every((r) => r.priority_rank === null)).toBe(true);
  });

  it('the MD puts them in order, and may clear the order', async () => {
    await asUser(db, 'gm');
    await db.query(`UPDATE public.gm_priorities SET priority_rank = 2 WHERE id = $1`, [a]);
    await db.query(`UPDATE public.gm_priorities SET priority_rank = 1 WHERE id = $1`, [c]);
    const ordered = await db.query<{ title: string }>(
      `SELECT title FROM public.gm_priorities WHERE id = ANY($1::uuid[]) AND priority_rank IS NOT NULL ORDER BY priority_rank`,
      [[a, b, c]],
    );
    expect(ordered.rows.map((r) => r.title)).toEqual(['Target C', 'Target A']);

    const cleared = await db.query(`UPDATE public.gm_priorities SET priority_rank = NULL WHERE id = $1`, [a]);
    expect(cleared.affectedRows).toBe(1);
  });

  it('a rank outside 1 to 100 is refused', async () => {
    await asUser(db, 'gm');
    await expect(db.query(`UPDATE public.gm_priorities SET priority_rank = 0 WHERE id = $1`, [a])).rejects.toThrow(
      /gm_priorities_rank_range/,
    );
    await expect(db.query(`UPDATE public.gm_priorities SET priority_rank = 101 WHERE id = $1`, [a])).rejects.toThrow(
      /gm_priorities_rank_range/,
    );
  });

  it('the assignee cannot change the order, only the status', async () => {
    await asUser(db, 'calabar');
    await expect(db.query(`UPDATE public.gm_priorities SET priority_rank = 1 WHERE id = $1`, [b])).rejects.toThrow(
      /may only update the status/,
    );
    const status = await db.query(`UPDATE public.gm_priorities SET status = 'in_progress' WHERE id = $1`, [b]);
    expect(status.affectedRows).toBe(1);
  });

  it('the assignee can read the rank of their own published items', async () => {
    await asUser(db, 'calabar');
    const res = await db.query<{ priority_rank: number | null }>(
      `SELECT priority_rank FROM public.gm_priorities WHERE id = $1`,
      [c],
    );
    expect(res.rows[0].priority_rank).toBe(1);
  });
});
