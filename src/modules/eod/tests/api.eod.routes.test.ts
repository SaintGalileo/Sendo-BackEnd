/**
 * API tests for the EOD router. A minimal Express app mounts eodRouter behind the same auth chain
 * as src/routes/index.ts (authMiddleware, then roleMiddleware). Only the database client is
 * replaced, with a recording fake, so these tests cover HTTP status codes, gates and validation
 * without a live Supabase project. RLS itself is covered by the PGlite suites.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_SECRET = 'api-test-secret';
});

const state = vi.hoisted(() => ({
  team: null as null | Record<string, unknown>,
  isGm: false,
  isReader: false,
  writes: [] as Array<{ table: string; method: string; payload: unknown }>,
}));

vi.mock('../scopedSupabase', () => {
  class EodConfigError extends Error {}

  function builder(table: string) {
    let lastWrite: { table: string; method: string; payload: unknown } | undefined;
    const api: any = new Proxy(function chainTarget() {}, {
      get(_target, prop: string) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
            Promise.resolve({ data: [], error: null }).then(resolve, reject);
        }
        if (prop === 'maybeSingle' || prop === 'single') {
          return async () => {
            if (table === 'team_members' && prop === 'maybeSingle') {
              return { data: state.team, error: null };
            }
            const payload = lastWrite ? lastWrite.payload : null;
            return { data: payload, error: null };
          };
        }
        return (...args: unknown[]) => {
          if (['upsert', 'insert', 'update', 'delete'].includes(prop)) {
            lastWrite = { table, method: prop, payload: args[0] };
            state.writes.push(lastWrite);
          }
          return api;
        };
      },
    });
    return api;
  }

  return {
    EodConfigError,
    createUserScopedClient: () => ({
      from: (table: string) => builder(table),
      // A MD is also a reader (super admin with full read access). A reader need not be the MD.
      rpc: async (name: string) => ({
        data: name === 'is_gm' ? state.isGm : name === 'is_eod_reader' ? state.isGm || state.isReader : null,
        error: null,
      }),
    }),
  };
});

import { authMiddleware } from '../../../common/middleware/auth.middleware';
import { roleMiddleware } from '../../../common/middleware/role.middleware';
import { eodRouter } from '../eod.routes';
import { addCalendarDays, isReportingDay, lagosDateOf } from '../lagosTime';

const UID_ADMIN = '00000000-0000-4000-8000-000000000101';
const UID_GM = '00000000-0000-4000-8000-000000000102';
const UID_UYO = '00000000-0000-4000-8000-000000000103';
const TEAM_ID = '00000000-0000-4000-8000-000000000203';
const PRIORITY_ID = '00000000-0000-4000-8000-000000000301';

function sign(payload: Record<string, unknown>): string {
  return jwt.sign(payload, 'api-test-secret');
}
const UID_CEO = '00000000-0000-4000-8000-000000000104';

const tokens = {
  admin: () => sign({ id: UID_ADMIN, role: 'admin', roles: ['admin'] }),
  gm: () => sign({ id: UID_GM, role: 'super_admin', roles: ['super_admin', 'admin'] }),
  /** Super admin who is neither the MD nor on the roster (for example the CEO or CTO). */
  reader: () => sign({ id: UID_CEO, role: 'super_admin', roles: ['super_admin', 'admin'] }),
  uyo: () => sign({ id: UID_UYO, role: 'admin', roles: ['admin'] }),
};

function lagosToday(): string {
  return lagosDateOf(new Date());
}

/** Today (Lagos): the only day a roster member may record. The daily suite pins today to a Wednesday. */
function openReportingDay(): string {
  return lagosToday();
}

/** The next Monday-Saturday day after today (Lagos). */
function futureReportingDay(): string {
  let day = addCalendarDays(lagosToday(), 1);
  while (!isReportingDay(day)) day = addCalendarDays(day, 1);
  return day;
}

const VALID_CITY_ADMIN_PULSE = {
  merchants_contacted: 5,
  couriers_contacted: 3,
  merchant_signed_up_ids: [] as string[],
  courier_recruited_ids: [] as string[],
  issues_faced: '',
};

let server: http.Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/eod', authMiddleware, roleMiddleware(['admin', 'super_admin']), eodRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  state.team = null;
  state.isGm = false;
  state.isReader = false;
  state.writes.length = 0;
});

async function call(method: string, path: string, options: { token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const contentType = res.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');
  return { status: res.status, headers: res.headers, json: isJson ? await res.json() : null, text: isJson ? '' : await res.text() };
}

describe('authentication and roles', () => {
  it('returns 401 with no token', async () => {
    expect((await call('GET', '/eod/me')).status).toBe(401);
  });

  it('returns 401 with a token signed by another secret', async () => {
    const forged = jwt.sign({ id: UID_GM, roles: ['super_admin'] }, 'attacker-secret');
    expect((await call('GET', '/eod/me', { token: forged })).status).toBe(401);
  });

  it('returns 403 for an ordinary admin on every MD route and the export', async () => {
    const token = tokens.admin();
    const gmRoutes: Array<[string, string, unknown?]> = [
      ['GET', '/eod/gm/home'],
      ['GET', '/eod/gm/overview?week=2026-11-30'],
      ['GET', `/eod/gm/people/${UID_UYO}/history?week=2026-11-30`],
      ['GET', '/eod/gm/team'],
      ['PUT', `/eod/gm/team/${UID_UYO}`, { pulse_role: 'city_admin', city: 'Uyo', display_name: 'X' }],
      ['GET', '/eod/gm/priorities'],
      ['POST', '/eod/gm/priorities', { assignee_id: TEAM_ID, title: 'x', week_start_date: '2026-11-30', deadline_date: '2026-12-04' }],
      ['PATCH', `/eod/gm/priorities/${PRIORITY_ID}`, { title: 'x' }],
      ['DELETE', `/eod/gm/priorities/${PRIORITY_ID}`],
      ['PUT', '/eod/gm/priorities/rank', { assignee_id: TEAM_ID, week_start_date: '2026-11-30', ordered_ids: [] }],
      ['GET', `/eod/gm/priorities/${PRIORITY_ID}/events`],
      ['PATCH', `/eod/gm/people/${UID_UYO}/pulses/2026-12-03/gm-note`, { gm_note: 'Follow up' }],
      ['PATCH', `/eod/gm/people/${UID_UYO}/weekly/2026-11-30/gm-note`, { gm_note: 'Follow up' }],
      ['GET', '/eod/gm/export?week=2026-11-30&format=pdf'],
      ['GET', '/eod/gm/export?week=2026-11-30&format=csv'],
    ];
    for (const [method, path, body] of gmRoutes) {
      const res = await call(method, path, { token, body });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(state.writes).toHaveLength(0);
  });

  it('returns 403 for a super_admin token when the database says the user is not MD', async () => {
    state.isGm = false;
  state.isReader = false;
    const res = await call('GET', '/eod/gm/home', { token: tokens.gm() });
    expect(res.status).toBe(403);
  });

  it('lets an MD confirmed by the database reach the MD handlers', async () => {
    state.isGm = true;
    const res = await call('GET', '/eod/gm/team', { token: tokens.gm() });
    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
  });

  it('returns the caller capabilities from /me without exposing other people', async () => {
    const res = await call('GET', '/eod/me', { token: tokens.admin() });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ timezone: 'Africa/Lagos', teamMember: null, isGm: false });
  });
});

describe('daily pulses', () => {
  // Pin the clock: a roster member may record only today, so the suite needs a fixed "today".
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T10:00:00Z'));
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  it('returns 403 for an admin who is not on the roster', async () => {
    const res = await call('PUT', `/eod/pulses/${openReportingDay()}`, {
      token: tokens.admin(),
      body: VALID_CITY_ADMIN_PULSE,
    });
    expect(res.status).toBe(403);
    expect(state.writes).toHaveLength(0);
  });

  it('rejects user_id in the body with 400 and writes nothing', async () => {
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const res = await call('PUT', `/eod/pulses/${openReportingDay()}`, {
      token: tokens.uyo(),
      body: { ...VALID_CITY_ADMIN_PULSE, user_id: UID_GM },
    });
    expect(res.status).toBe(400);
    expect(res.json.errors.join(' ')).toMatch(/not allowed/);
    expect(state.writes).toHaveLength(0);
  });

  it('rejects a body with role or city fields the caller does not own', async () => {
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const res = await call('PUT', `/eod/pulses/${openReportingDay()}`, {
      token: tokens.uyo(),
      body: { ...VALID_CITY_ADMIN_PULSE, city: 'Calabar', pulse_role: 'engineer' },
    });
    expect(res.status).toBe(400);
    expect(state.writes).toHaveLength(0);
  });

  it('rejects engineer fields on a City Admin body, and City Admin fields on an Engineer body', async () => {
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const engineerBody = await call('PUT', `/eod/pulses/${openReportingDay()}`, {
      token: tokens.uyo(),
      body: { worked_on: 'Checkout' },
    });
    expect(engineerBody.status).toBe(400);

    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'engineer', city: null, display_name: 'Mr. Daniel', active: true };
    const cityBody = await call('PUT', `/eod/pulses/${openReportingDay()}`, {
      token: tokens.uyo(),
      body: VALID_CITY_ADMIN_PULSE,
    });
    expect(cityBody.status).toBe(400);
  });

  it('rejects a future date and a Sunday with 422 and 400', async () => {
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const future = await call('PUT', `/eod/pulses/${futureReportingDay()}`, {
      token: tokens.uyo(),
      body: VALID_CITY_ADMIN_PULSE,
    });
    expect(future.status).toBe(422);
    expect(state.writes).toHaveLength(0);

    const sunday = await call('PUT', '/eod/pulses/2026-11-29', { token: tokens.uyo(), body: VALID_CITY_ADMIN_PULSE });
    expect(sunday.status).toBe(400);
    expect(state.writes).toHaveLength(0);
  });

  it('a City Admin cannot record yesterday: the day is over and only the MD can change it', async () => {
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const yesterday = addCalendarDays(lagosToday(), -1);
    const res = await call('PUT', `/eod/pulses/${yesterday}`, { token: tokens.uyo(), body: VALID_CITY_ADMIN_PULSE });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.json)).toMatch(/This day is over. Only the MD can change it./);
    expect(state.writes).toHaveLength(0);
  });

  it('saves a valid City Admin pulse, takes identity from the token and defaults issues to None', async () => {
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const res = await call('PUT', `/eod/pulses/${openReportingDay()}`, {
      token: tokens.uyo(),
      body: { ...VALID_CITY_ADMIN_PULSE, issues_faced: undefined },
    });
    expect(res.status).toBe(200);
    const write = state.writes.find((w) => w.table === 'daily_pulses');
    expect(write?.method).toBe('upsert');
    expect(write?.payload).toMatchObject({ user_id: UID_UYO, merchants_contacted: 5, issues_faced: 'None' });
  });
});

describe('MD export', () => {
  it('returns a CSV with a UTF-8 BOM and an attachment filename for MD', async () => {
    state.isGm = true;
    const res = await fetch(`${base}/eod/gm/export?week=2026-11-30&format=csv&dataset=daily`, {
      headers: { authorization: `Bearer ${tokens.gm()}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/csv/);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="sendo-eod-daily-2026-11-30-to-2026-12-05.csv"');
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    // Read raw bytes: fetch's text() strips the byte-order mark, so check it directly.
    const bytes = Buffer.from(await res.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.toString('utf8', 3)).toMatch(/^"Reporting date \(WAT\)","Name"/);
  });

  it('returns a PDF for MD', async () => {
    state.isGm = true;
    const res = await fetch(`${base}/eod/gm/export?week=2026-11-30&format=pdf&dataset=weekly`, {
      headers: { authorization: `Bearer ${tokens.gm()}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('rejects an unsupported format and a range over 366 days', async () => {
    state.isGm = true;
    const badFormat = await call('GET', '/eod/gm/export?week=2026-11-30&format=xlsx', { token: tokens.gm() });
    expect(badFormat.status).toBe(400);
    const tooLong = await call('GET', '/eod/gm/export?from=2025-01-06&to=2026-12-05', { token: tokens.gm() });
    expect(tooLong.status).toBe(400);
  });
});

describe('super-admin read access and MD-only writes', () => {
  it('a super admin who is not the MD reads the MD views', async () => {
    state.isReader = true;
    const res = await call('GET', '/eod/gm/team', { token: tokens.reader() });
    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
  });

  it('a super admin who is not the MD cannot write priorities, the roster or employee reports', async () => {
    state.isReader = true;
    const post = await call('POST', '/eod/gm/priorities', { token: tokens.reader(), body: {} });
    expect(post.status).toBe(403);
    const rank = await call('PUT', '/eod/gm/priorities/rank', { token: tokens.reader(), body: {} });
    expect(rank.status).toBe(403);
    const roster = await call('PUT', `/eod/gm/team/${UID_UYO}`, { token: tokens.reader(), body: {} });
    expect(roster.status).toBe(403);
    const edit = await call('PUT', `/eod/gm/people/${UID_UYO}/pulses/${openReportingDay()}`, {
      token: tokens.reader(),
      body: VALID_CITY_ADMIN_PULSE,
    });
    expect(edit.status).toBe(403);
    expect(state.writes).toHaveLength(0);
  });

  it('an ordinary admin cannot read the MD views, even if a reader flag were set', async () => {
    state.isReader = true;
    const res = await call('GET', '/eod/gm/overview', { token: tokens.admin() });
    expect(res.status).toBe(403);
  });

  it('the MD corrects a roster member pulse, and the write is attributed to that member', async () => {
    state.isGm = true;
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const res = await call('PUT', `/eod/gm/people/${UID_UYO}/pulses/${openReportingDay()}`, {
      token: tokens.gm(),
      body: { ...VALID_CITY_ADMIN_PULSE, edit_reason: 'Phone submission was missed; backfilling from notes.' },
    });
    expect(res.status).toBe(200);
    const write = state.writes.find((w) => w.table === 'daily_pulses');
    expect(write?.method).toBe('upsert');
    expect(write?.payload).toMatchObject({ user_id: UID_UYO, merchants_contacted: 5 });
    const audit = state.writes.find((w) => w.table === 'eod_report_edit_events');
    expect(audit?.method).toBe('insert');
    expect(audit?.payload).toMatchObject({
      kind: 'daily_pulse',
      subject_user_id: UID_UYO,
      action: 'create',
      reason: 'Phone submission was missed; backfilling from notes.',
      actor_user_id: UID_GM,
    });
  });

  it('the MD edit route refuses a save without an audit reason', async () => {
    state.isGm = true;
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const res = await call('PUT', `/eod/gm/people/${UID_UYO}/pulses/${openReportingDay()}`, {
      token: tokens.gm(),
      body: VALID_CITY_ADMIN_PULSE,
    });
    expect(res.status).toBe(400);
    expect(state.writes).toHaveLength(0);
  });

  it('the MD edit route refuses a date before the launch floor (2 December 2026)', async () => {
    state.isGm = true;
    state.team = { id: TEAM_ID, user_id: UID_UYO, pulse_role: 'city_admin', city: 'Uyo', display_name: 'Blair', active: true };
    const res = await call('PUT', `/eod/gm/people/${UID_UYO}/pulses/2026-11-30`, {
      token: tokens.gm(),
      body: { ...VALID_CITY_ADMIN_PULSE, edit_reason: 'Testing launch floor.' },
    });
    expect(res.status).toBe(422);
    expect(res.json.message).toMatch(/2 December 2026/);
    expect(state.writes).toHaveLength(0);
  });

  it('the MD edit route returns 404 for a user who is not on the roster', async () => {
    state.isGm = true;
    state.team = null;
    const res = await call('PUT', `/eod/gm/people/${UID_UYO}/pulses/${openReportingDay()}`, {
      token: tokens.gm(),
      body: { ...VALID_CITY_ADMIN_PULSE, edit_reason: 'Would edit if on roster.' },
    });
    expect(res.status).toBe(404);
    expect(state.writes).toHaveLength(0);
  });
});