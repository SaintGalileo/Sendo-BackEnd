import { describe, expect, it } from 'vitest';

import {
  buildLeaderboard,
  bucketsFor,
  DILIGENT_ENGINEER_ID,
  type LeaderboardFacts,
} from '../leaderboard';

const TODAY = '2026-12-12';

function facts(extra?: Partial<LeaderboardFacts>): LeaderboardFacts {
  return {
    people: [
      { userId: 'ada', displayName: 'Ada', pulseRole: 'city_admin', city: 'Calabar' },
      { userId: 'ben', displayName: 'Ben', pulseRole: 'city_admin', city: 'Uyo' },
      { userId: 'eng', displayName: 'Eng', pulseRole: 'engineer', city: null },
    ],
    pulses: [],
    weeks: [],
    orders: [],
    ...extra,
  };
}

describe('leaderboard buckets', () => {
  it('uses one point per reporting day for this week', () => {
    const buckets = bucketsFor('week', TODAY);
    expect(buckets.map((b) => b.label)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
  });

  it('uses one point per reporting day for this month so the line can stay wavy', () => {
    const buckets = bucketsFor('month', TODAY);
    expect(buckets.length).toBeGreaterThan(6);
    expect(buckets.every((b) => b.day === true)).toBe(true);
    expect(buckets.some((b) => /\d/.test(b.label))).toBe(true);
  });
});

describe('leaderboard scores', () => {
  it('scores a weekday from days and on-time only, and parks weekly extras on Saturday', () => {
    const series = buildLeaderboard(
      facts({
        pulses: [
          { userId: 'ada', date: '2026-12-07', late: false, merchantsSignedUp: 2, couriersRecruited: 0 },
          { userId: 'ben', date: '2026-12-07', late: false, merchantsSignedUp: 0, couriersRecruited: 0 },
          { userId: 'ada', date: '2026-12-12', late: false, merchantsSignedUp: 2, couriersRecruited: 1 },
          { userId: 'ben', date: '2026-12-12', late: true, merchantsSignedUp: 1, couriersRecruited: 0 },
        ],
        weeks: [
          { userId: 'ada', weekStart: '2026-12-07', socialPosts: 4, tasksDone: 0, targetsTotal: 2, targetsDone: 2 },
          { userId: 'ben', weekStart: '2026-12-07', socialPosts: 0, tasksDone: 0, targetsTotal: 2, targetsDone: 1 },
        ],
        orders: [
          { city: 'Calabar', date: '2026-12-08', count: 10 },
          { city: 'Uyo', date: '2026-12-09', count: 5 },
        ],
      }),
      'week',
      TODAY,
    );

    const ada = series.find((s) => s.userId === 'ada')!;
    const ben = series.find((s) => s.userId === 'ben')!;
    const monday = ada.points[0];
    const saturday = ada.points[5];

    expect(monday.score).toBe(60);
    expect(monday.ordersCompleted).toBe(0);
    expect(monday.socialPosts).toBe(0);
    expect(ben.points[0].score).toBe(35);

    expect(saturday.socialPosts).toBe(4);
    expect(saturday.ordersCompleted).toBe(10);
    expect(saturday.ordersBonus).toBe(15);
    expect(saturday.targetsBonus).toBe(10);
    expect(saturday.score).toBeGreaterThan(100);
    expect(ben.points[5].targetsBonus).toBe(0);
    expect(ben.points[5].ordersBonus).toBe(7.5);
  });

  it('scores a lone engineer against the diligent baseline, with extras as a features bonus', () => {
    const series = buildLeaderboard(
      facts({
        pulses: [{ userId: 'eng', date: '2026-12-12', late: false, merchantsSignedUp: 0, couriersRecruited: 0 }],
        weeks: [{ userId: 'eng', weekStart: '2026-12-07', socialPosts: 0, tasksDone: 2, targetsTotal: 0, targetsDone: 0 }],
      }),
      'week',
      TODAY,
    );
    const eng = series.find((s) => s.userId === 'eng')!;
    const baseline = series.find((s) => s.userId === DILIGENT_ENGINEER_ID)!;
    expect(baseline).toBeTruthy();
    expect(eng.points[0].score).toBe(0);
    expect(eng.points[5].tasksDone).toBe(2);
    // Full day + on-time (35) + capped task bar (65) + features bonus for 1 extra past bar (15) = 115
    expect(eng.points[5].featuresBonus).toBe(15);
    expect(eng.points[5].score).toBe(115);
    expect(eng.points[5].score).toBeGreaterThan(baseline.points[5].score);
    expect(baseline.points[5].featuresBonus).toBe(0);
    expect(eng.points[5].targetsBonus).toBe(0);
  });

  it('treats matching the diligent bar as the expected line, not a win', () => {
    const series = buildLeaderboard(
      facts({
        pulses: [{ userId: 'eng', date: '2026-12-12', late: false, merchantsSignedUp: 0, couriersRecruited: 0 }],
        weeks: [{ userId: 'eng', weekStart: '2026-12-07', socialPosts: 0, tasksDone: 2, targetsTotal: 2, targetsDone: 2 }],
      }),
      'week',
      TODAY,
    );
    const eng = series.find((s) => s.userId === 'eng')!;
    const baseline = series.find((s) => s.userId === DILIGENT_ENGINEER_ID)!;
    expect(eng.points[5].targetsBonus).toBe(10);
    expect(eng.points[5].featuresBonus).toBe(0);
    expect(eng.points[5].score).toBe(baseline.points[5].score);
  });

  it('does not award the targets bonus when nothing was assigned', () => {
    const series = buildLeaderboard(
      facts({
        pulses: [{ userId: 'ada', date: '2026-12-12', late: false, merchantsSignedUp: 1, couriersRecruited: 0 }],
        weeks: [{ userId: 'ada', weekStart: '2026-12-07', socialPosts: 0, tasksDone: 0, targetsTotal: 0, targetsDone: 0 }],
      }),
      'week',
      TODAY,
    );
    expect(series.find((s) => s.userId === 'ada')!.points[5].targetsBonus).toBe(0);
  });
});
