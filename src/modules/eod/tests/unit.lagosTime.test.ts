import { describe, expect, it } from 'vitest';

import {
  addCalendarDays,
  expectedReportingDaysBetween,
  expectedWeekStartsBetween,
  isCalendarDate,
  isMonday,
  isReportingDay,
  lagosDateOf,
  lagosInstant,
  mondayOf,
  pulseDueAt,
  pulseLateAfter,
  reportingDaysBetween,
  saturdayOf,
  sundayOf,
  weekStartsBetween,
  weeklyDueAt,
  weeklyLateAfter,
} from '../lagosTime';
import { pulseDayStatus, priorityTiming, weeklyDisplayStatus, computeCoverage } from '../coverage';

describe('lagosDateOf: Africa/Lagos is UTC+1 with no DST', () => {
  it('rolls over to the next Lagos day at 23:00 UTC (00:00 WAT)', () => {
    expect(lagosDateOf(new Date('2026-12-03T22:59:59.999Z'))).toBe('2026-12-03');
    expect(lagosDateOf(new Date('2026-12-03T23:00:00.000Z'))).toBe('2026-12-04');
  });

  it('gives the same offset in winter and summer (no daylight saving)', () => {
    expect(lagosDateOf(new Date('2026-01-15T23:30:00Z'))).toBe('2026-01-16');
    expect(lagosDateOf(new Date('2026-07-15T23:30:00Z'))).toBe('2026-07-16');
  });
});

describe('calendar dates', () => {
  it('rejects impossible and malformed dates', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true);
    expect(isCalendarDate('2026-02-30')).toBe(false);
    expect(isCalendarDate('2026-13-01')).toBe(false);
    expect(isCalendarDate('2026-12-3')).toBe(false);
    expect(isCalendarDate('2026-12-03T00:00:00Z')).toBe(false);
    expect(isCalendarDate(20261203)).toBe(false);
  });

  it('handles month and year boundaries when adding days', () => {
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addCalendarDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addCalendarDays('2028-02-28', 1)).toBe('2028-02-29');
  });
});

describe('Monday-Saturday reporting week', () => {
  it('treats Sunday as the end of the week, not a reporting day', () => {
    expect(isReportingDay('2026-12-05')).toBe(true); // Saturday
    expect(isReportingDay('2026-12-06')).toBe(false); // Sunday
    expect(isMonday('2026-11-30')).toBe(true);
  });

  it('maps any day to its Monday and Saturday, and the Sunday review day', () => {
    expect(mondayOf('2026-12-06')).toBe('2026-11-30'); // Sunday belongs to the week that started the Monday before
    expect(mondayOf('2026-12-03')).toBe('2026-11-30');
    expect(saturdayOf('2026-11-30')).toBe('2026-12-05');
    expect(sundayOf('2026-11-30')).toBe('2026-12-06');
  });

  it('lists only Monday-Saturday days in a range and crosses month ends', () => {
    expect(reportingDaysBetween('2026-11-28', '2026-12-02')).toEqual([
      '2026-11-28',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
    ]);
    expect(weekStartsBetween('2026-12-03', '2026-12-14')).toEqual(['2026-11-30', '2026-12-07', '2026-12-14']);
  });

  it('expects only days and weeks from the launch floor onwards', () => {
    expect(expectedReportingDaysBetween('2026-11-28', '2026-12-03')).toEqual(['2026-12-02', '2026-12-03']);
    // The week of 23 November is due on Sunday 29 November, before launch; the week of 30 November counts.
    expect(expectedWeekStartsBetween('2026-11-20', '2026-12-08')).toEqual(['2026-11-30', '2026-12-07']);
  });
});

describe('due instants are exact Lagos times', () => {
  it('pulses are due at 20:00 WAT, which is 19:00 UTC', () => {
    expect(pulseDueAt('2026-12-03').toISOString()).toBe('2026-12-03T19:00:00.000Z');
    expect(lagosInstant('2026-12-03', '20:00').toISOString()).toBe('2026-12-03T19:00:00.000Z');
  });

  it('weekly reports are due Sunday 20:00 WAT', () => {
    expect(weeklyDueAt('2026-11-30').toISOString()).toBe('2026-12-06T19:00:00.000Z');
  });

  it('the late marker is 21:00 WAT for a pulse and Sunday 21:00 WAT for a weekly report', () => {
    expect(pulseLateAfter('2026-12-03').toISOString()).toBe('2026-12-03T20:00:00.000Z');
    expect(weeklyLateAfter('2026-11-30').toISOString()).toBe('2026-12-06T20:00:00.000Z');
  });
});

describe('coverage cutoffs: 20:00 is a marker, a day is missing only once it is over', () => {
  const submitted = new Set<string>();
  const today = '2026-12-03';

  it('is due before the 21:00 marker, including the 20:00 to 21:00 range', () => {
    expect(pulseDayStatus(today, submitted, new Date('2026-12-03T18:59:59.000Z'))).toBe('due'); // 19:59:59 WAT
    expect(pulseDayStatus(today, submitted, new Date('2026-12-03T19:00:00.000Z'))).toBe('due'); // 20:00 WAT
    expect(pulseDayStatus(today, submitted, new Date('2026-12-03T19:59:59.000Z'))).toBe('due'); // 20:59:59 WAT
  });

  it('becomes overdue, not missing, from 21:00 until midnight (a late submission is still accepted)', () => {
    expect(pulseDayStatus(today, submitted, new Date('2026-12-03T20:00:00.000Z'))).toBe('overdue'); // 21:00 WAT
    expect(pulseDayStatus(today, submitted, new Date('2026-12-03T22:59:59.000Z'))).toBe('overdue'); // 23:59:59 WAT
  });

  it('becomes missing once the day is over', () => {
    expect(pulseDayStatus(today, submitted, new Date('2026-12-03T23:00:00.000Z'))).toBe('missing'); // 00:00 WAT, next day
  });

  it('counts late submissions without treating them as missing', () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const coverage = computeCoverage(
      '2026-12-08',
      '2026-12-10',
      new Set(['2026-12-08', '2026-12-09']),
      now,
      new Set(['2026-12-09']),
    );
    expect(coverage.submitted).toBe(2);
    expect(coverage.late).toBe(1);
    expect(coverage.days.map((d) => d.late)).toEqual([false, true, false]);
    expect(coverage.missing).toBe(1);
  });

  it('counts an overdue day separately and keeps it out of the closed percentage', () => {
    const now = new Date('2026-12-03T20:30:00.000Z'); // 21:30 WAT
    const coverage = computeCoverage('2026-12-02', '2026-12-03', new Set(['2026-12-02']), now);
    expect(coverage.overdue).toBe(1);
    expect(coverage.missing).toBe(0);
    expect(coverage.percentage).toBe(100);
    expect(coverage.streak).toBe(1);
  });

  it('marks past days missing and future days upcoming', () => {
    const now = new Date('2026-12-03T10:00:00.000Z');
    expect(pulseDayStatus('2026-12-02', submitted, now)).toBe('missing');
    expect(pulseDayStatus('2026-12-04', submitted, now)).toBe('upcoming');
  });

  it('keeps missing days out of the zero count and reports the percentage on closed days only', () => {
    const now = new Date('2026-12-11T10:00:00.000Z');
    const coverage = computeCoverage('2026-12-07', '2026-12-10', new Set(['2026-12-07']), now);
    expect(coverage.expected).toBe(4);
    expect(coverage.submitted).toBe(1);
    expect(coverage.missing).toBe(3);
    expect(coverage.missingDates).toEqual(['2026-12-08', '2026-12-09', '2026-12-10']);
    expect(coverage.percentage).toBe(25);
  });

  it('never expects a pulse before the launch floor (2 December 2026)', () => {
    const now = new Date('2026-12-03T10:00:00.000Z');
    const coverage = computeCoverage('2026-11-20', '2026-12-03', new Set(), now);
    expect(coverage.days.map((d) => d.date)).toEqual(['2026-12-02', '2026-12-03']);
    expect(coverage.missingDates).toEqual(['2026-12-02']);
    expect(coverage.due).toBe(1);
  });

  it('reports a null percentage when no day has closed yet', () => {
    const now = new Date('2026-12-07T10:00:00.000Z');
    const coverage = computeCoverage('2026-12-07', '2026-12-12', new Set(), now);
    expect(coverage.percentage).toBeNull();
    expect(coverage.missing).toBe(0);
    expect(coverage.due).toBe(1);
  });
});

describe('weekly and priority status', () => {
  it('shows a week as due through the Sunday 20:00 to 21:00 marker range, then overdue', () => {
    const atDue = new Date('2026-12-06T19:00:00.000Z'); // 20:00 WAT
    const beforeMarker = new Date('2026-12-06T19:59:59.000Z'); // 20:59:59 WAT
    const atMarker = new Date('2026-12-06T20:00:00.000Z'); // 21:00 WAT
    expect(weeklyDisplayStatus('2026-11-30', null, atDue)).toBe('due');
    expect(weeklyDisplayStatus('2026-11-30', null, beforeMarker)).toBe('due');
    expect(weeklyDisplayStatus('2026-11-30', null, atMarker)).toBe('overdue');
    expect(weeklyDisplayStatus('2026-11-30', 'submitted', atMarker)).toBe('submitted');
  });

  it('flags priorities due within 48 hours and overdue ones, but never a done priority', () => {
    const now = new Date('2026-12-03T12:00:00.000Z');
    expect(priorityTiming(new Date('2026-12-04T11:00:00.000Z'), 'in_progress', now)).toBe('due_soon');
    expect(priorityTiming(new Date('2026-12-02T11:00:00.000Z'), 'not_started', now)).toBe('overdue');
    expect(priorityTiming(new Date('2026-12-02T11:00:00.000Z'), 'done', now)).toBe('done');
    expect(priorityTiming(new Date('2026-12-10T11:00:00.000Z'), 'not_started', now)).toBe('upcoming');
  });
});
