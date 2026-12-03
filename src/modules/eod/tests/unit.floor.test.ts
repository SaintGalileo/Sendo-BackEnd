/**
 * Launch floor: no report before 2 December 2026. A weekly report is due on its Sunday, so its Sunday
 * must be on or after 2 December.
 * A roster member records only the current period (today's pulse, this week's report). The GM may act
 * on any period from the floor onwards, but never on a future date.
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

  it('accepts 2 December 2026 itself (a Wednesday) for the GM', () => {
    expect(pulseDateProblem('2026-12-02', at('2026-12-02'), { gm: true })).toBeNull();
  });
});

describe('daily pulse: only today is open to a roster member', () => {
  it('accepts today for a roster member', () => {
    expect(pulseDateProblem('2026-12-23', at('2026-12-23'))).toBeNull();
  });

  it('locks a day once it is over, for a roster member', () => {
    expect(pulseDateProblem('2026-12-22', at('2026-12-23'))).toMatch(/This day is over. Only the GM can change it./);
  });

  it('lets the GM act on a finished day', () => {
    expect(pulseDateProblem('2026-12-22', at('2026-12-23'), { gm: true })).toBeNull();
    expect(pulseDateProblem('2026-12-02', at('2026-12-23'), { gm: true })).toBeNull();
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

  it('accepts the week of 30 November 2026 while it is current (it ends on Sunday 6 December)', () => {
    expect(weekProblem('2026-11-30', at('2026-12-06'))).toBeNull();
  });

  it('rejects a non-Monday and a future week', () => {
    expect(weekProblem('2026-12-08', at('2026-12-16'))).toMatch(/Monday/);
    expect(weekProblem('2026-12-28', at('2026-12-16'), { gm: true })).toMatch(/future week/);
  });
});

describe('weekly report: only the current week is open to a roster member', () => {
  it('accepts the current week for a roster member', () => {
    // Monday 21 December 2026 starts the week that contains Wednesday 23 December.
    expect(weekProblem('2026-12-21', at('2026-12-23'))).toBeNull();
  });

  it('locks a week once it is over, for a roster member', () => {
    expect(weekProblem('2026-12-14', at('2026-12-23'))).toMatch(/This week is over. Only the GM can change it./);
  });

  it('lets the GM act on a finished week', () => {
    expect(weekProblem('2026-12-14', at('2026-12-23'), { gm: true })).toBeNull();
    expect(weekProblem('2026-11-30', at('2027-02-08'), { gm: true })).toBeNull();
  });
});
