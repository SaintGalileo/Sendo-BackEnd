import { describe, expect, it } from 'vitest';

import {
  cityAdminPulseSchema,
  cityAdminWeeklySchema,
  engineerPulseSchema,
  engineerWeeklySchema,
  filterQuerySchema,
  parseReportFilters,
  priorityCreateSchema,
  priorityRankSchema,
  priorityUpdateSchema,
  rosterUpsertSchema,
  validateWith,
} from '../eod.validation';
import { lastDaysWindow } from '../coverage';
import { MAX_DAILY_ENGINEER_TEXT, NONE_TEXT } from '../eod.constants';

const GUID = '00000000-0000-4000-8000-000000000001';
const GUID_B = '00000000-0000-4000-8000-000000000002';
const GUID_C = '00000000-0000-4000-8000-000000000003';

const VALID_CITY_ADMIN = {
  merchants_contacted: 5,
  couriers_contacted: 3,
  merchant_signed_up_ids: [GUID, GUID_B],
  courier_recruited_ids: [GUID_C],
  issues_faced: 'Power cut in the afternoon',
};

type AnyOutcome = { ok: true; value: any } | { ok: false; errors: string[] };

function expectOk<T = any>(outcome: AnyOutcome): T {
  if (!outcome.ok) throw new Error(`Expected valid input, got: ${outcome.errors.join('; ')}`);
  return outcome.value as T;
}

function expectFail(outcome: AnyOutcome): string[] {
  if (outcome.ok) throw new Error('Expected validation to fail');
  return outcome.errors;
}

describe('daily pulse validation (City Admin)', () => {
  it('accepts whole, non-negative counts and derives signup counts from IDs', () => {
    const value = expectOk(validateWith(cityAdminPulseSchema, VALID_CITY_ADMIN));
    expect(value.merchants_contacted).toBe(5);
    expect(value.merchants_signed_up).toBe(2);
    expect(value.couriers_recruited).toBe(1);
    expect(value.merchant_signed_up_ids).toEqual([GUID, GUID_B]);
  });

  it('rejects a missing signup ID array', () => {
    const { merchant_signed_up_ids: _omit, ...rest } = VALID_CITY_ADMIN;
    expectFail(validateWith(cityAdminPulseSchema, rest));
  });

  it('turns blank issues into the explicit "None" marker, not an empty string', () => {
    const value = expectOk(validateWith(cityAdminPulseSchema, { ...VALID_CITY_ADMIN, issues_faced: '   ' }));
    expect(value.issues_faced).toBe(NONE_TEXT);
    const omitted = expectOk(
      validateWith(cityAdminPulseSchema, { ...VALID_CITY_ADMIN, issues_faced: undefined }),
    );
    expect(omitted.issues_faced).toBe(NONE_TEXT);
  });

  it.each([
    ['a negative count', { merchants_contacted: -1 }],
    ['a fraction', { couriers_contacted: 1.5 }],
    ['a numeric string for contacted', { merchants_contacted: '4' }],
    ['a value above the ceiling', { couriers_contacted: 100001 }],
    ['a non-uuid signup id', { merchant_signed_up_ids: ['not-a-uuid'] }],
    ['a boolean', { merchants_contacted: true }],
    ['null for a required count', { merchants_contacted: null }],
  ])('rejects %s', (_label, patch) => {
    expectFail(validateWith(cityAdminPulseSchema, { ...VALID_CITY_ADMIN, ...patch }));
  });

  it('rejects unknown keys, including attempts to set the user or the role', () => {
    const errors = expectFail(
      validateWith(cityAdminPulseSchema, { ...VALID_CITY_ADMIN, user_id: GUID, pulse_role: 'engineer' }),
    );
    expect(errors.join(' ')).toMatch(/not allowed/);
  });

  it('rejects a missing required count', () => {
    const { merchants_contacted: _omit, ...rest } = VALID_CITY_ADMIN;
    expectFail(validateWith(cityAdminPulseSchema, rest));
  });

  it('rejects engineer fields on a City Admin body', () => {
    expectFail(validateWith(cityAdminPulseSchema, { ...VALID_CITY_ADMIN, worked_on: 'Something' }));
  });
});

describe('daily pulse validation (Engineer)', () => {
  it('requires worked-on text and defaults challenges to None', () => {
    const value = expectOk(validateWith(engineerPulseSchema, { worked_on: 'Checkout fix' }));
    expect(value.challenges).toBe(NONE_TEXT);
  });

  it('rejects blank worked-on text and text above the length cap, and allows long entries up to it', () => {
    expectFail(validateWith(engineerPulseSchema, { worked_on: '   ' }));
    expectFail(validateWith(engineerPulseSchema, { worked_on: 'x'.repeat(MAX_DAILY_ENGINEER_TEXT + 1) }));
    expectFail(validateWith(engineerPulseSchema, { worked_on: 'Fix', challenges: 'x'.repeat(MAX_DAILY_ENGINEER_TEXT + 1) }));
    expectOk(validateWith(engineerPulseSchema, { worked_on: 'x'.repeat(MAX_DAILY_ENGINEER_TEXT) }));
  });
});

describe('weekly report validation', () => {
  it('turns blank weekly text into null (not entered), and blank counts into null', () => {
    const value = expectOk(
      validateWith(cityAdminWeeklySchema, { slowed_progress: '  ', social_media_post_count: '' }),
    );
    expect(value.slowed_progress).toBeNull();
    expect(value.social_media_post_count).toBeNull();
    expect(value.what_i_tried).toBeNull();
    expect(value.what_worked).toBeNull();
    expect(value.what_did_not_work).toBeNull();
    expect(value.weekly_issues).toEqual([]);
  });

  it('takes the four weekly reflections and no longer accepts the combined box or couriers verified', () => {
    const ok = expectOk(
      validateWith(cityAdminWeeklySchema, {
        what_i_tried: ' Door to door ',
        what_worked: 'Referrals',
        what_did_not_work: 'Flyers',
        slowed_progress: 'Power cuts',
        next_week_priorities: 'Sign 5 merchants',
      }),
    );
    expect(ok.what_i_tried).toBe('Door to door');
    expectFail(validateWith(cityAdminWeeklySchema, { tried_worked_failed: 'old' }));
    expectFail(validateWith(cityAdminWeeklySchema, { couriers_verified: 3 }));
  });

  it('marks recurring issues and keeps the list small and well formed', () => {
    const ok = expectOk(
      validateWith(cityAdminWeeklySchema, {
        weekly_issues: [{ text: 'Network down in Uyo', recurring: true }, { text: 'Late rider' }],
      }),
    );
    expect(ok.weekly_issues).toEqual([
      { text: 'Network down in Uyo', recurring: true },
      { text: 'Late rider', recurring: false },
    ]);
    expectFail(validateWith(cityAdminWeeklySchema, { weekly_issues: [{ text: '   ' }] }));
    expectFail(validateWith(cityAdminWeeklySchema, { weekly_issues: [{ text: 'x', recurring: 'yes' }] }));
    expectFail(validateWith(cityAdminWeeklySchema, { weekly_issues: Array(31).fill({ text: 'x' }) }));
  });

  it('accepts only http and https links and caps the number of links', () => {
    expectFail(validateWith(cityAdminWeeklySchema, { social_media_post_count: 1, social_media_links: ['javascript:alert(1)'] }));
    expectFail(validateWith(cityAdminWeeklySchema, { social_media_post_count: 51, social_media_links: Array(51).fill('https://example.com/p') }));
    const ok = expectOk(
      validateWith(cityAdminWeeklySchema, {
        social_media_post_count: 1,
        social_media_links: ['https://www.instagram.com/p/abc'],
      }),
    );
    expect(ok.social_media_links).toEqual(['https://www.instagram.com/p/abc']);
  });

  it('rejects an unknown status and a non-integer version', () => {
    expectFail(validateWith(cityAdminWeeklySchema, { status: 'approved' }));
    expectFail(validateWith(engineerWeeklySchema, { version: 1.5 }));
  });

  it('validates engineer task statuses against done, in progress and blocked', () => {
    expectFail(validateWith(engineerWeeklySchema, { task_status: [{ title: 'Ship', status: 'maybe' }] }));
    expectFail(validateWith(engineerWeeklySchema, { task_status: [{ title: 'Ship', status: 'not_started' }] }));
    const ok = expectOk(
      validateWith(engineerWeeklySchema, { task_status: [{ title: 'Ship', status: 'done' }] }),
    );
    expect(ok.task_status[0].status).toBe('done');
    expectOk(validateWith(engineerWeeklySchema, { task_status: [{ title: 'Ship', status: 'in_progress' }] }));
  });

  it('requires a one-line reason for a blocked task', () => {
    const missing = expectFail(validateWith(engineerWeeklySchema, { task_status: [{ title: 'Ship', status: 'blocked' }] }));
    expect(missing.join(' ')).toMatch(/blocked task needs a one-line reason/i);
    expectFail(validateWith(engineerWeeklySchema, { task_status: [{ title: 'Ship', status: 'blocked', note: '   ' }] }));
    const ok = expectOk(
      validateWith(engineerWeeklySchema, {
        task_status: [{ title: 'Ship', status: 'blocked', note: 'Waiting on the payment provider' }],
      }),
    );
    expect(ok.task_status[0].note).toBe('Waiting on the payment provider');
  });

  const longEnough = 'x'.repeat(40);

  it('requires reflections, next-week priorities, and N matching links when City Admin submits', () => {
    const short = expectFail(
      validateWith(cityAdminWeeklySchema, {
        status: 'submitted',
        social_media_post_count: 0,
        what_i_tried: 'short',
        what_worked: longEnough,
        what_did_not_work: longEnough,
        slowed_progress: longEnough,
        next_week_priorities: longEnough,
      }),
    );
    expect(short.join(' ')).toMatch(/at least 40/i);

    const mismatch = expectFail(
      validateWith(cityAdminWeeklySchema, {
        status: 'submitted',
        social_media_post_count: 2,
        social_media_links: ['https://example.com/a'],
        what_i_tried: longEnough,
        what_worked: longEnough,
        what_did_not_work: longEnough,
        slowed_progress: longEnough,
        next_week_priorities: longEnough,
      }),
    );
    expect(mismatch.join(' ')).toMatch(/exactly 2/i);

    const ok = expectOk(
      validateWith(cityAdminWeeklySchema, {
        status: 'submitted',
        social_media_post_count: 2,
        social_media_links: ['https://example.com/a', 'https://example.com/b'],
        what_i_tried: longEnough,
        what_worked: longEnough,
        what_did_not_work: longEnough,
        slowed_progress: longEnough,
        next_week_priorities: longEnough,
        sunday_extras: 'Fixed a merchant call',
      }),
    );
    expect(ok.sunday_extras).toBe('Fixed a merchant call');
  });

  it('allows a City Admin draft with blank reflections, still matching link count when set', () => {
    expectOk(validateWith(cityAdminWeeklySchema, { status: 'draft' }));
    expectFail(
      validateWith(cityAdminWeeklySchema, {
        status: 'draft',
        social_media_post_count: 1,
        social_media_links: [],
      }),
    );
  });

  it('requires at least one task and next-week priorities when Engineer submits', () => {
    expectFail(validateWith(engineerWeeklySchema, { status: 'submitted', task_status: [] }));
    expectFail(
      validateWith(engineerWeeklySchema, {
        status: 'submitted',
        task_status: [{ title: 'Ship', status: 'done' }],
        next_week_priorities: 'short',
      }),
    );
    const ok = expectOk(
      validateWith(engineerWeeklySchema, {
        status: 'submitted',
        task_status: [{ title: 'Ship', status: 'done' }],
        next_week_priorities: longEnough,
        sunday_extras: null,
      }),
    );
    expect(ok.task_status).toHaveLength(1);
  });

  it('rejects legacy outstanding_work and blockers on Engineer weekly writes', () => {
    expectFail(validateWith(engineerWeeklySchema, { outstanding_work: 'still open' }));
    expectFail(validateWith(engineerWeeklySchema, { blockers: 'waiting' }));
  });
});

describe('priority and roster validation', () => {
  const basePriority = {
    assignee_id: GUID,
    title: 'Launch the Calabar onboarding',
    week_start_date: '2026-11-30',
    deadline_date: '2026-12-04',
  };

  it('accepts a Monday week start and defaults to not started and unpublished', () => {
    const value = expectOk(validateWith(priorityCreateSchema, basePriority));
    expect(value.status).toBe('not_started');
    expect(value.is_published).toBe(false);
  });

  it('rejects a week start that is not a Monday, and an assignee that is not a UUID', () => {
    expectFail(validateWith(priorityCreateSchema, { ...basePriority, week_start_date: '2026-12-01' }));
    expectFail(validateWith(priorityCreateSchema, { ...basePriority, assignee_id: 'not-a-uuid' }));
  });

  it('requires a city for City Admins and forbids one for the Engineer', () => {
    expectFail(validateWith(rosterUpsertSchema, { pulse_role: 'city_admin', display_name: 'A' }));
    expectFail(validateWith(rosterUpsertSchema, { pulse_role: 'engineer', city: 'Uyo', display_name: 'B' }));
    expectFail(validateWith(rosterUpsertSchema, { pulse_role: 'city_admin', city: 'Lagos', display_name: 'C' }));
    const engineer = expectOk(validateWith(rosterUpsertSchema, { pulse_role: 'engineer', display_name: 'Mr. Daniel' }));
    expect(engineer.city).toBeNull();
    expect(engineer.active).toBe(true);
  });
});

describe('report filters', () => {
  it('expands a week shortcut to Monday to Saturday', () => {
    const outcome = parseReportFilters({ week: '2026-11-30' }, { from: '2026-01-01', to: '2026-01-02' });
    expect(expectOk(outcome)).toMatchObject({ from: '2026-11-30', to: '2026-12-05' });
  });

  it('uses the caller defaults when no range is given', () => {
    const window = lastDaysWindow(new Date('2026-12-03T10:00:00Z'), 14);
    expect(expectOk(parseReportFilters({}, window))).toMatchObject({ from: '2026-11-20', to: '2026-12-03' });
  });

  it('rejects a reversed range, a range over 366 days, a bad person id and unknown keys', () => {
    const defaults = { from: '2026-01-01', to: '2026-01-02' };
    expect(expectFail(parseReportFilters({ from: '2026-12-03', to: '2026-12-01' }, defaults))).toEqual(
      expect.arrayContaining([expect.stringMatching(/on or before/)]),
    );
    expect(expectFail(parseReportFilters({ from: '2025-01-01', to: '2026-12-31' }, defaults)).join(' ')).toMatch(/366/);
    expectFail(parseReportFilters({ person: 'me' }, defaults));
    expectFail(parseReportFilters({ from: '2026-12-01', to: '2026-12-02', user_id: GUID }, defaults));
  });

  it('accepts only csv or pdf for export format', () => {
    expectFail(validateWith(filterQuerySchema, { format: 'xlsx' }));
    expectOk(validateWith(filterQuerySchema, { format: 'pdf' }));
  });
});

describe('priority rank validation', () => {
  it('accepts a rank from 1 to 100 or null, and rejects anything else', () => {
    expectOk(validateWith(priorityUpdateSchema, { priority_rank: 1 }));
    expectOk(validateWith(priorityUpdateSchema, { priority_rank: null }));
    expectFail(validateWith(priorityUpdateSchema, { priority_rank: 0 }));
    expectFail(validateWith(priorityUpdateSchema, { priority_rank: 101 }));
    expectFail(validateWith(priorityUpdateSchema, { priority_rank: '2' }));
  });

  it('takes an ordered list of target ids for one person and week, and an empty list clears the order', () => {
    const base = { assignee_id: GUID, week_start_date: '2026-11-30' };
    expectOk(validateWith(priorityRankSchema, { ...base, ordered_ids: [GUID] }));
    expectOk(validateWith(priorityRankSchema, { ...base, ordered_ids: [] }));
    expectFail(validateWith(priorityRankSchema, { ...base }));
    expectFail(validateWith(priorityRankSchema, { ...base, ordered_ids: ['nope'] }));
    expectFail(validateWith(priorityRankSchema, { ...base, week_start_date: '2026-12-01', ordered_ids: [] }));
  });
});
