/**
 * Launch floor: no report before 2 December 2026. A weekly report is due on its Sunday, so its Sunday
 * must be on or after 2 December.
 * The GM may skip the owner windows (14 days, 8 weeks) but never the floor or the future rule.
 */
import { describe, expect, it } from 'vitest';

import { pulseDateProblem } from '../services/dailyPulse.service';
import { weekProblem } from '../services/weeklyReport.service';

const at = (iso: string) => new Date(`${iso}T10:00:00Z`);

describe('daily pulse floor', () => {
  it('rejects any date before 2 December 2026, for everyone', () => {
    expect(pulseDateProblem('2026-11-30', at('2026-12-03'))).toMatch(/from 2 December 2026/);
    expect(pulseDateProblem('2026-11-30', at('2026-12-03'), { gm: true })).toMatch(/from 2 December 2026/);
  });

  it('accepts 2 December 2026 itself (a Wednesday)', () => {
    expect(pulseDateProblem('2026-12-02', at('2026-12-03'))).toBeNull();
  });

  it('applies the 14-day window to owners, but not to the GM', () => {
    // 2 December is 18 days before 20 December: outside an owner's window, inside the GM's.
    expect(pulseDateProblem('2026-12-02', at('2026-12-20'))).toMatch(/up to 14 days back/);
    expect(pulseDateProblem('2026-12-02', at('2026-12-20'), { gm: true })).toBeNull();
  });

  it('still rejects future dates and Sundays for the GM', () => {
    expect(pulseDateProblem('2026-12-25', at('2026-12-20'), { gm: true })).toMatch(/future date/);
    expect(pulseDateProblem('2026-12-06', at('2026-12-20'), { gm: true })).toMatch(/Monday to Saturday/);
  });
});

describe('weekly report floor (the week is due on its Sunday)', () => {
  it('rejects a week whose Sunday is before 2 December 2026, for everyone', () => {
    // The week of 23 November ends on Sunday 29 November.
    expect(weekProblem('2026-11-23', at('2026-12-03'))).toMatch(/from 2 December 2026/);
    expect(weekProblem('2026-11-23', at('2026-12-03'), { gm: true })).toMatch(/from 2 December 2026/);
  });

  it('accepts the week of 30 November 2026, which ends on Sunday 6 December', () => {
    expect(weekProblem('2026-11-30', at('2026-12-03'))).toBeNull();
    expect(weekProblem('2026-11-30', at('2026-12-07'))).toBeNull();
  });

  it('applies the 8-week window to owners, but not to the GM', () => {
    // Monday 8 February 2027 minus 8 weeks is 14 December 2026, so 30 November is outside an owner's window.
    expect(weekProblem('2026-11-30', at('2027-02-08'))).toMatch(/up to 8 weeks back/);
    expect(weekProblem('2026-11-30', at('2027-02-08'), { gm: true })).toBeNull();
  });

  it('rejects a non-Monday and a future week', () => {
    expect(weekProblem('2026-12-08', at('2026-12-16'))).toMatch(/Monday/);
    expect(weekProblem('2026-12-28', at('2026-12-16'), { gm: true })).toMatch(/future week/);
  });
});
