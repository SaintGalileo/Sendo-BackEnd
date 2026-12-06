import type { SupabaseClient } from '@supabase/supabase-js';

import { toEodError } from '../eod.errors';
import { lagosDateOf, mondayOf } from '../lagosTime';
import {
  buildLeaderboard,
  periodBounds,
  type LeaderboardFacts,
  type LeaderboardPeriod,
  type LeaderboardSeries,
} from '../leaderboard';

export interface LeaderboardResponse {
  period: LeaderboardPeriod;
  from: string;
  to: string;
  generatedAt: string;
  series: LeaderboardSeries[];
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** Loads aggregate facts through the security-definer function, then scores them in TypeScript. */
export async function loadLeaderboard(
  client: SupabaseClient,
  period: LeaderboardPeriod,
  now: Date,
): Promise<LeaderboardResponse> {
  const today = lagosDateOf(now);
  const bounds = periodBounds(period, today);
  const from = mondayOf(bounds.from);
  const { data, error } = await client.rpc('eod_leaderboard_facts', { p_from: from, p_to: bounds.to });
  if (error) throw toEodError(error);

  const raw = (data ?? {}) as Record<string, unknown>;
  const weeklies = asArray<{ userId: string; weekStart: string; socialPosts: number; tasksDone: number }>(raw.weeklies);
  const targets = asArray<{ userId: string; weekStart: string; total: number; done: number }>(raw.targets);
  const weekKeys = new Set<string>();
  for (const row of weeklies) weekKeys.add(`${row.userId}|${row.weekStart}`);
  for (const row of targets) weekKeys.add(`${row.userId}|${row.weekStart}`);

  const facts: LeaderboardFacts = {
    people: asArray(raw.people),
    pulses: asArray(raw.pulses),
    orders: asArray(raw.orders),
    weeks: [...weekKeys].map((key) => {
      const [userId, weekStart] = key.split('|');
      const weekly = weeklies.find((row) => row.userId === userId && row.weekStart === weekStart);
      const target = targets.find((row) => row.userId === userId && row.weekStart === weekStart);
      return {
        userId,
        weekStart,
        socialPosts: weekly?.socialPosts ?? 0,
        tasksDone: weekly?.tasksDone ?? 0,
        targetsTotal: target?.total ?? 0,
        targetsDone: target?.done ?? 0,
      };
    }),
  };

  return {
    period,
    from: bounds.from,
    to: bounds.to,
    generatedAt: now.toISOString(),
    series: buildLeaderboard(facts, period, today),
  };
}
