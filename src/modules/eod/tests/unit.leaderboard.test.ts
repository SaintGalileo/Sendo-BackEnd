import { describe, expect, it } from 'vitest';

import { buildLeaderboard, bucketsFor, type LeaderboardFacts } from '../leaderboard';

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

  it('uses one point per week for this month, not one per day', () => {
    const buckets = bucketsFor('month', TODAY);
    expect(buckets.length).toBeGreaterThan(0);
    expect(buckets.every((b) => b.day === false)).toBe(true);
    expect(buckets.length).toBeLessThan(bucketsFor('week', TODAY).length + 10);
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

  it('gives a lone engineer their own bucket score, and zero when nothing was reported', () => {
    const series = buildLeaderboard(
      facts({
        pulses: [{ userId: 'eng', date: '2026-12-12', late: false, merchantsSignedUp: 0, couriersRecruited: 0 }],
        weeks: [{ userId: 'eng', weekStart: '2026-12-07', socialPosts: 0, tasksDone: 2, targetsTotal: 0, targetsDone: 0 }],
      }),
      'week',
      TODAY,
    );
    const eng = series.find((s) => s.userId === 'eng')!;
    expect(eng.points[0].score).toBe(0);
    expect(eng.points[5].tasksDone).toBe(2);
    expect(eng.points[5].score).toBe(100);
    expect(eng.points[5].targetsBonus).toBe(0);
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
