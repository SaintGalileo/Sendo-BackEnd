/**
 * Export tables: the weekly export carries the weekly reflection, recurring issues, orders completed,
 * GM target progress and the late label; the daily export carries the late label.
 */
import { describe, expect, it } from 'vitest';

import { buildExportTable } from '../export/dataset';
import type { GmOverview } from '../services/gmReporting.service';

const WEEK = '2026-11-30';

function overview(): GmOverview {
  const report = {
    id: 'r1',
    user_id: 'u1',
    pulse_role: 'city_admin',
    city: 'Uyo',
    week_start_date: WEEK,
    status: 'submitted',
    submitted_at: '2026-12-06T21:30:00Z',
    submitted_late: true,
    version: 2,
    couriers_verified: null,
    social_media_post_count: 5,
    social_media_links: ['https://www.instagram.com/p/a', 'https://www.instagram.com/p/b'],
    slowed_progress: 'Power cuts',
    tried_worked_failed: null,
    what_i_tried: 'Door to door',
    what_worked: 'Referrals',
    what_did_not_work: 'Flyers',
    weekly_issues: [
      { text: 'Network down', recurring: true },
      { text: 'Late rider', recurring: false },
    ],
    task_status: null,
    outstanding_work: null,
    blockers: null,
    next_week_priorities: 'Sign 5 merchants',
    sunday_extras: 'Called one merchant',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-06T21:30:00Z',
  };
  const engineerReport = {
    ...report,
    id: 'r2',
    user_id: 'u2',
    pulse_role: 'engineer',
    city: null,
    submitted_late: false,
    task_status: [
      { title: 'Exports', status: 'done' },
      { title: 'Payouts', status: 'blocked', note: 'Waiting on the bank' },
    ],
    what_i_tried: null,
    what_worked: null,
    what_did_not_work: null,
    weekly_issues: [],
    slowed_progress: null,
    social_media_post_count: null,
    social_media_links: [],
  };
  const pulse = {
    id: 'p1',
    user_id: 'u1',
    pulse_role: 'city_admin',
    city: 'Uyo',
    report_date: '2026-12-02',
    merchants_contacted: 4,
    merchants_signed_up: 2,
    couriers_contacted: 3,
    couriers_recruited: 1,
    issues_faced: 'None',
    worked_on: null,
    challenges: null,
    submitted_late: true,
    created_at: '2026-12-02T21:30:00Z',
    updated_at: '2026-12-02T21:30:00Z',
  };
  const coverage = (date: string) => ({
    days: [{ date, status: 'submitted', late: true }],
    expected: 1,
    submitted: 1,
    missing: 0,
    due: 0,
    overdue: 0,
    upcoming: 0,
    late: 1,
    percentage: 100,
    streak: 1,
    missingDates: [],
  });
  return {
    generatedAt: '2026-12-07T08:00:00Z',
    timezone: 'Africa/Lagos',
    today: '2026-12-07',
    filters: { from: '2026-11-30', to: '2026-12-06', person: null, city: null, role: null },
    people: [
      {
        userId: 'u1',
        teamMemberId: 't1',
        displayName: 'Blessing Ukap',
        pulseRole: 'city_admin',
        city: 'Uyo',
        active: true,
        coverage: coverage('2026-12-02'),
        totals: {},
        totalsSource: {},
        latestSubmitted: null,
        weeks: [
          {
            weekStart: WEEK,
            status: 'submitted',
            dueAt: '2026-12-06T19:00:00Z',
            report,
            ordersCompleted: 17,
            targets: { total: 3, done: 2 },
          },
        ],
      },
      {
        userId: 'u2',
        teamMemberId: 't2',
        displayName: 'Daniel Ogarekpe',
        pulseRole: 'engineer',
        city: null,
        active: true,
        coverage: { ...coverage('2026-12-02'), days: [] },
        totals: {},
        totalsSource: {},
        latestSubmitted: null,
        weeks: [
          {
            weekStart: WEEK,
            status: 'submitted',
            dueAt: '2026-12-06T19:00:00Z',
            report: engineerReport,
            ordersCompleted: null,
            targets: { total: 0, done: 0 },
          },
        ],
      },
    ],
    pulses: [{ ...pulse, displayName: 'Blessing Ukap' }],
    weeklyReports: [],
  } as unknown as GmOverview;
}

describe('weekly export', () => {
  const table = buildExportTable(overview(), 'weekly');
  const column = (name: string) => table.headers.indexOf(name);
  const cell = (row: number, name: string) => table.rows[row][column(name)];

  it('has one cell per header and one width per header', () => {
    expect(table.rows.every((r) => r.length === table.headers.length)).toBe(true);
    expect(table.widths.length).toBe(table.headers.length);
  });

  it('carries the weekly reflection, issues, orders completed, targets and the late label for a City Admin', () => {
    expect(cell(0, 'What I tried')).toBe('Door to door');
    expect(cell(0, 'What worked')).toBe('Referrals');
    expect(cell(0, 'What did not work')).toBe('Flyers');
    expect(cell(0, 'What slowed me down')).toBe('Power cuts');
    expect(cell(0, 'Issues faced')).toBe('Network down (recurring); Late rider');
    expect(cell(0, 'Recurring issues')).toBe(1);
    expect(cell(0, 'Orders completed (city)')).toBe(17);
    expect(cell(0, 'GM targets done')).toBe('2 of 3');
    expect(cell(0, 'Late')).toBe('Late');
    expect(cell(0, 'Targets and priorities for next week')).toBe('Sign 5 merchants');
    expect(cell(0, 'Couriers contacted')).toBe(3);
  });

  it('shows the Engineer tasks with their status and the reason for a blocked one', () => {
    expect(cell(1, 'Task status')).toBe('Exports [Done]; Payouts [Blocked: Waiting on the bank]');
    expect(cell(1, 'Late')).toBe('');
    expect(cell(1, 'Orders completed (city)')).toBe('');
    expect(cell(1, 'GM targets done')).toBe('');
  });

  it('exports Sunday extras on the combined weekly sheet', () => {
    expect(table.headers).toContain('Sunday extras');
    expect(cell(0, 'Sunday extras')).toBe('Called one merchant');
  });

  it('uses Engineer-only columns when the overview is filtered to engineers', () => {
    const data = overview();
    data.filters.role = 'engineer';
    data.people = data.people.filter((p) => p.pulseRole === 'engineer');
    const eng = buildExportTable(data, 'weekly');
    expect(eng.headers).toContain('Task status');
    expect(eng.headers).toContain('Sunday extras');
    expect(eng.headers).not.toContain('Merchants contacted');
    expect(eng.headers).not.toContain('Social Media post count');
    expect(eng.rows[0][eng.headers.indexOf('Task status')]).toMatch(/Exports/);
  });

  it('no longer exports couriers verified or the combined reflection box', () => {
    expect(table.headers).not.toContain('Couriers verified');
    expect(table.headers).not.toContain('Tried, worked, failed');
  });
});

describe('daily export', () => {
  it('labels a late submission', () => {
    const table = buildExportTable(overview(), 'daily');
    const late = table.headers.indexOf('Late');
    expect(late).toBeGreaterThan(-1);
    expect(table.rows[0][late]).toBe('Late');
    expect(table.rows[0].length).toBe(table.headers.length);
    expect(table.widths.length).toBe(table.headers.length);
  });
});
