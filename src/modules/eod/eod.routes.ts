/**
 * EOD Pulse and GM reporting routes. Mounted at /eod behind authMiddleware and
 * roleMiddleware(['admin', 'super_admin']) in src/routes/index.ts.
 *
 * Identity always comes from the verified session (req.user.id). Bodies and queries that try to
 * set user_id, role, city or team_member_id are rejected by the validation schemas.
 */
import { Request, Response, Router } from 'express';

import { EodHttpError } from './eod.errors';
import {
  eodContext,
  getEod,
  handle,
  requireEodReader,
  requireGm,
  requireTeamMember,
  TeamMemberRecord,
} from './eod.context';
import {
  cityAdminPulseSchema,
  cityAdminWeeklySchema,
  engineerPulseSchema,
  engineerWeeklySchema,
  exportQuerySchema,
  gmEditReasonSchema,
  gmNoteSchema,
  leaderboardQuerySchema,
  guidParam,
  parseReportFilters,
  priorityCreateSchema,
  priorityRankSchema,
  priorityStatusSchema,
  priorityUpdateSchema,
  reportingDateParam,
  rosterUpsertSchema,
  validateWith,
  weekStartParam,
} from './eod.validation';
import { listReportEdits, logReportEdit } from './services/reportEditAudit.service';
import { loadRosterMember } from './services/gmEdit.service';
import { lagosDateOf, saturdayOf } from './lagosTime';
import { sinceLaunchWindow, computeCoverage, priorityTiming } from './coverage';
import {
  assertReportingDateAllowed,
  CityAdminPulseValues,
  EngineerPulseValues,
  getPulseForUser,
  listOwnPulses,
  listPulsesForUser,
  pulseDateProblem,
  setPulseGmNote,
  upsertOwnPulse,
  withPulseAuditName,
  withPulseAuditNames,
} from './services/dailyPulse.service';
import {
  assertVerifiedSignupIds,
  listVerifiedCouriersForPicker,
  listVerifiedMerchantsForPicker,
  parseIdsQuery,
  resolveCouriersByIds,
  resolveMerchantsByIds,
} from './services/eodPickers.service';
import {
  assertWeekAllowed,
  buildOwnWeeklyView,
  weekProblem,
  getWeeklyReportForUser,
  saveOwnWeeklyReport,
  setWeeklyGmNote,
  withWeeklyAuditNames,
} from './services/weeklyReport.service';
import {
  createPriority,
  deletePriority,
  listMyPublishedPriorities,
  listPriorityEvents,
  listPrioritiesForGm,
  rankPriorities,
  updateOwnPriorityStatus,
  updatePriority,
} from './services/gmPriority.service';
import {
  buildGmHome,
  buildGmOverview,
  buildPersonHistory,
  loadRoster,
  RosterInput,
  upsertRosterMember,
} from './services/gmReporting.service';
import { loadLeaderboard } from './services/leaderboard.service';
import type { LeaderboardPeriod } from './leaderboard';
import { buildExportTable } from './export/dataset';
import { toCsv } from './export/csv';
import { renderPdf } from './export/pdf';

export const eodRouter = Router();

eodRouter.use(eodContext);
eodRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

function invalid(res: Response, errors: string[]): Response {
  return res.status(400).json({ success: false, message: errors[0] ?? 'Invalid request', errors });
}

function teamOf(res: Response): TeamMemberRecord {
  const team = getEod(res).team;
  if (!team) throw new EodHttpError(403, 'EOD reporting is only for the City Admins and Engineer on the team.');
  return team;
}

function paramOf(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

/** Peel the required GM audit reason off a body so pulse/weekly schemas stay unknown(false). */
function takeGmEditReason(body: unknown): { ok: true; reason: string; rest: unknown } | { ok: false; errors: string[] } {
  const record =
    body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const reasonResult = validateWith<{ edit_reason: string }>(gmEditReasonSchema, {
    edit_reason: record.edit_reason,
  });
  if (!reasonResult.ok) return { ok: false, errors: reasonResult.errors };
  const { edit_reason: _ignored, ...rest } = record;
  return { ok: true, reason: reasonResult.value.edit_reason, rest };
}

// ---------------------------------------------------------------------------------------------
// Identity and capabilities (any admin session)
// ---------------------------------------------------------------------------------------------

eodRouter.get(
  '/me',
  handle(async (_req, res) => {
    const ctx = getEod(res);
    const teamResult = await ctx.client
      .from('team_members')
      .select('id, user_id, pulse_role, city, display_name, active')
      .eq('user_id', ctx.userId)
      .maybeSingle();
    if (teamResult.error) throw teamResult.error;

    const isSuperAdmin = ctx.roles.includes('super_admin');
    const [gmResult, readerResult] = await Promise.all([
      isSuperAdmin ? ctx.client.rpc('is_gm') : Promise.resolve({ data: false, error: null }),
      isSuperAdmin ? ctx.client.rpc('is_eod_reader') : Promise.resolve({ data: false, error: null }),
    ]);
    if (gmResult.error) throw gmResult.error;
    if (readerResult.error) throw readerResult.error;

    const team = teamResult.data as TeamMemberRecord | null;
    res.json({
      success: true,
      data: {
        timezone: 'Africa/Lagos',
        today: lagosDateOf(new Date()),
        teamMember: team && team.active ? team : null,
        isGm: gmResult.data === true,
        isReader: readerResult.data === true,
      },
    });
  }),
);

// ---------------------------------------------------------------------------------------------
// Verified merchant / courier pickers for City Admin signup fields
// ---------------------------------------------------------------------------------------------

eodRouter.get(
  '/pickers/merchants',
  requireTeamMember,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const team = teamOf(res);
    const ids = parseIdsQuery(req.query.ids);
    if (ids.length) {
      const rows = await resolveMerchantsByIds(ctx.client, ids);
      return res.json({ success: true, data: rows });
    }
    const createdOn = validateWith<string>(reportingDateParam, String(req.query.date ?? ''));
    if (!createdOn.ok) return invalid(res, createdOn.errors);
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const city =
      typeof req.query.city === 'string' && req.query.city.trim()
        ? req.query.city.trim()
        : team.city;
    const rows = await listVerifiedMerchantsForPicker(ctx.client, {
      createdOn: createdOn.value,
      city,
      search,
    });
    res.json({ success: true, data: rows });
  }),
);

eodRouter.get(
  '/pickers/couriers',
  requireTeamMember,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const ids = parseIdsQuery(req.query.ids);
    if (ids.length) {
      const rows = await resolveCouriersByIds(ctx.client, ids);
      return res.json({ success: true, data: rows });
    }
    const createdOn = validateWith<string>(reportingDateParam, String(req.query.date ?? ''));
    if (!createdOn.ok) return invalid(res, createdOn.errors);
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const rows = await listVerifiedCouriersForPicker(ctx.client, {
      createdOn: createdOn.value,
      search,
    });
    res.json({ success: true, data: rows });
  }),
);

// Also available to GM/readers when editing someone else's pulse.
eodRouter.get(
  '/gm/pickers/merchants',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const ids = parseIdsQuery(req.query.ids);
    if (ids.length) {
      const rows = await resolveMerchantsByIds(ctx.client, ids);
      return res.json({ success: true, data: rows });
    }
    const createdOn = validateWith<string>(reportingDateParam, String(req.query.date ?? ''));
    if (!createdOn.ok) return invalid(res, createdOn.errors);
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const city = typeof req.query.city === 'string' ? req.query.city : undefined;
    const rows = await listVerifiedMerchantsForPicker(ctx.client, {
      createdOn: createdOn.value,
      city,
      search,
    });
    res.json({ success: true, data: rows });
  }),
);

eodRouter.get(
  '/gm/pickers/couriers',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const ids = parseIdsQuery(req.query.ids);
    if (ids.length) {
      const rows = await resolveCouriersByIds(ctx.client, ids);
      return res.json({ success: true, data: rows });
    }
    const createdOn = validateWith<string>(reportingDateParam, String(req.query.date ?? ''));
    if (!createdOn.ok) return invalid(res, createdOn.errors);
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const rows = await listVerifiedCouriersForPicker(ctx.client, {
      createdOn: createdOn.value,
      search,
    });
    res.json({ success: true, data: rows });
  }),
);

// ---------------------------------------------------------------------------------------------
// Daily pulses (City Admins and Engineer)
// ---------------------------------------------------------------------------------------------

eodRouter.get(
  '/pulses',
  requireTeamMember,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const now = new Date();
    const parsed = parseReportFilters(req.query as Record<string, unknown>, sinceLaunchWindow(now));
    if (!parsed.ok) return invalid(res, parsed.errors);

    const { from, to } = parsed.value;
    const pulses = await withPulseAuditNames(ctx.client, await listOwnPulses(ctx.client, from, to));
    res.json({
      success: true,
      data: {
        timezone: 'Africa/Lagos',
        today: lagosDateOf(now),
        from,
        to,
        pulses,
        coverage: computeCoverage(
          from,
          to,
          new Set(pulses.map((p) => p.report_date)),
          now,
          new Set(pulses.filter((p) => p.submitted_late).map((p) => p.report_date)),
        ),
      },
    });
  }),
);

eodRouter.get(
  '/pulses/:date',
  requireTeamMember,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const date = validateWith<string>(reportingDateParam, paramOf(req, 'date'));
    if (!date.ok) return invalid(res, date.errors);

    const now = new Date();
    const pulse = await withPulseAuditName(ctx.client, await getPulseForUser(ctx.client, ctx.userId, date.value));
    res.json({
      success: true,
      data: {
        reportDate: date.value,
        pulse,
        role: teamOf(res).pulse_role,
        city: teamOf(res).city,
        editable: pulseDateProblem(date.value, now) === null,
        editableReason: pulseDateProblem(date.value, now),
      },
    });
  }),
);

eodRouter.put(
  '/pulses/:date',
  requireTeamMember,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const team = teamOf(res);
    const date = validateWith<string>(reportingDateParam, paramOf(req, 'date'));
    if (!date.ok) return invalid(res, date.errors);

    const schema = team.pulse_role === 'city_admin' ? cityAdminPulseSchema : engineerPulseSchema;
    const body = validateWith<CityAdminPulseValues | EngineerPulseValues>(schema, req.body);
    if (!body.ok) return invalid(res, body.errors);

    const now = new Date();
    assertReportingDateAllowed(date.value, now);
    if (team.pulse_role === 'city_admin') {
      const cityValues = body.value as CityAdminPulseValues;
      await assertVerifiedSignupIds(ctx.client, {
        merchantIds: cityValues.merchant_signed_up_ids,
        courierIds: cityValues.courier_recruited_ids,
        createdOn: date.value,
        city: team.city,
      });
    }
    const pulse = await withPulseAuditName(
      ctx.client,
      await upsertOwnPulse(ctx.client, {
        userId: ctx.userId,
        reportDate: date.value,
        values: body.value,
      }),
    );
    res.json({ success: true, data: pulse });
  }),
);

// ---------------------------------------------------------------------------------------------
// Weekly reports (City Admins and Engineer)
// ---------------------------------------------------------------------------------------------

eodRouter.get(
  '/weekly/:weekStart',
  requireTeamMember,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const team = teamOf(res);
    const week = validateWith<string>(weekStartParam, paramOf(req, 'weekStart'));
    if (!week.ok) return invalid(res, week.errors);

    const view = await buildOwnWeeklyView(
      ctx.client,
      { userId: ctx.userId, pulseRole: team.pulse_role, city: team.city, weekStart: week.value },
      new Date(),
    );
    res.json({ success: true, data: view });
  }),
);

eodRouter.put(
  '/weekly/:weekStart',
  requireTeamMember,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const team = teamOf(res);
    const week = validateWith<string>(weekStartParam, paramOf(req, 'weekStart'));
    if (!week.ok) return invalid(res, week.errors);

    const schema = team.pulse_role === 'city_admin' ? cityAdminWeeklySchema : engineerWeeklySchema;
    const body = validateWith<Record<string, unknown> & { version?: number; status: 'draft' | 'submitted' }>(
      schema,
      req.body,
    );
    if (!body.ok) return invalid(res, body.errors);

    const now = new Date();
    assertWeekAllowed(week.value, now);
    const { version, ...fields } = body.value;
    const report = await saveOwnWeeklyReport(ctx.client, {
      userId: ctx.userId,
      weekStart: week.value,
      fields,
      expectedVersion: version,
    });
    res.json({ success: true, data: report });
  }),
);

// ---------------------------------------------------------------------------------------------
// Priorities seen by the assignee (RLS limits rows to the caller's published priorities)
// ---------------------------------------------------------------------------------------------

eodRouter.get(
  '/priorities/mine',
  handle(async (_req, res) => {
    const ctx = getEod(res);
    const now = new Date();
    const rows = await listMyPublishedPriorities(ctx.client, ctx.userId);
    res.json({
      success: true,
      data: rows.map((p) => ({ ...p, timing: priorityTiming(new Date(p.deadline_at), p.status, now) })),
    });
  }),
);

eodRouter.patch(
  '/priorities/:id/status',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const id = validateWith<string>(guidParam, paramOf(req, 'id'));
    if (!id.ok) return invalid(res, id.errors);
    const body = validateWith<{ status: 'not_started' | 'in_progress' | 'pending_review' | 'not_achieved'; miss_reason?: string }>(
      priorityStatusSchema,
      req.body,
    );
    if (!body.ok) return invalid(res, body.errors);

    const updated = await updateOwnPriorityStatus(ctx.client, id.value, body.value.status, body.value.miss_reason);
    res.json({ success: true, data: updated });
  }),
);

// Scores only. The SQL function checks GM, reader, or active roster, and returns counts with no notes.
eodRouter.get(
  '/leaderboard',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const parsed = validateWith<{ period: LeaderboardPeriod }>(leaderboardQuerySchema, req.query);
    if (!parsed.ok) return invalid(res, parsed.errors);
    const board = await loadLeaderboard(ctx.client, parsed.value.period, new Date());
    res.json({ success: true, data: board });
  }),
);

// ---------------------------------------------------------------------------------------------
// Super-admin read access (GM, Engineer, CEO, CTO). Writes below add requireGm on top of this.
// ---------------------------------------------------------------------------------------------

eodRouter.use('/gm', requireEodReader);

eodRouter.get(
  '/gm/home',
  handle(async (_req, res) => {
    const ctx = getEod(res);
    const home = await buildGmHome(ctx.client, new Date());
    res.json({ success: true, data: home });
  }),
);

eodRouter.get(
  '/gm/overview',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const now = new Date();
    const parsed = parseReportFilters(req.query as Record<string, unknown>, sinceLaunchWindow(now));
    if (!parsed.ok) return invalid(res, parsed.errors);
    const overview = await buildGmOverview(ctx.client, parsed.value, now);
    res.json({ success: true, data: overview });
  }),
);

eodRouter.get(
  '/gm/people/:userId/history',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const userId = validateWith<string>(guidParam, paramOf(req, 'userId'));
    if (!userId.ok) return invalid(res, userId.errors);
    const now = new Date();
    const parsed = parseReportFilters(req.query as Record<string, unknown>, sinceLaunchWindow(now));
    if (!parsed.ok) return invalid(res, parsed.errors);
    const history = await buildPersonHistory(ctx.client, userId.value, parsed.value, now);
    res.json({ success: true, data: history });
  }),
);

eodRouter.get(
  '/gm/team',
  handle(async (_req, res) => {
    const ctx = getEod(res);
    const roster = await loadRoster(ctx.client, {});
    res.json({ success: true, data: roster });
  }),
);

eodRouter.put(
  '/gm/team/:userId',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const userId = validateWith<string>(guidParam, paramOf(req, 'userId'));
    if (!userId.ok) return invalid(res, userId.errors);
    const body = validateWith<RosterInput>(rosterUpsertSchema, req.body);
    if (!body.ok) return invalid(res, body.errors);
    const member = await upsertRosterMember(ctx.client, userId.value, body.value);
    res.json({ success: true, data: member });
  }),
);

eodRouter.get(
  '/gm/priorities',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const week = req.query.week;
    const weekStarts: string[] = [];
    if (week !== undefined) {
      const parsed = validateWith<string>(weekStartParam, week);
      if (!parsed.ok) return invalid(res, parsed.errors);
      weekStarts.push(parsed.value);
    }
    const rows = await listPrioritiesForGm(ctx.client, { weekStarts });
    const now = new Date();
    res.json({
      success: true,
      data: rows.map((p) => ({ ...p, timing: priorityTiming(new Date(p.deadline_at), p.status, now) })),
    });
  }),
);

eodRouter.post(
  '/gm/priorities',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const body = validateWith<Parameters<typeof createPriority>[1]>(priorityCreateSchema, req.body);
    if (!body.ok) return invalid(res, body.errors);
    const created = await createPriority(ctx.client, body.value);
    res.status(201).json({ success: true, data: created });
  }),
);

eodRouter.put(
  '/gm/priorities/rank',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const body = validateWith<{ assignee_id: string; week_start_date: string; ordered_ids: string[] }>(
      priorityRankSchema,
      req.body,
    );
    if (!body.ok) return invalid(res, body.errors);
    const ranked = await rankPriorities(ctx.client, {
      assigneeId: body.value.assignee_id,
      weekStart: body.value.week_start_date,
      orderedIds: body.value.ordered_ids,
    });
    res.json({ success: true, data: ranked });
  }),
);

eodRouter.patch(
  '/gm/priorities/:id',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const id = validateWith<string>(guidParam, paramOf(req, 'id'));
    if (!id.ok) return invalid(res, id.errors);
    const body = validateWith<Parameters<typeof updatePriority>[2]>(priorityUpdateSchema, req.body);
    if (!body.ok) return invalid(res, body.errors);
    const updated = await updatePriority(ctx.client, id.value, body.value);
    res.json({ success: true, data: updated });
  }),
);

eodRouter.delete(
  '/gm/priorities/:id',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const id = validateWith<string>(guidParam, paramOf(req, 'id'));
    if (!id.ok) return invalid(res, id.errors);
    await deletePriority(ctx.client, id.value);
    res.json({ success: true, data: { id: id.value } });
  }),
);

eodRouter.get(
  '/gm/priorities/:id/events',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const id = validateWith<string>(guidParam, paramOf(req, 'id'));
    if (!id.ok) return invalid(res, id.errors);
    const events = await listPriorityEvents(ctx.client, id.value);
    res.json({ success: true, data: events });
  }),
);

eodRouter.get(
  '/gm/export',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const now = new Date();
    const query = req.query as Record<string, unknown>;

    const options = validateWith<{ format: 'csv' | 'pdf'; dataset: 'daily' | 'weekly' }>(exportQuerySchema, query);
    if (!options.ok) return invalid(res, options.errors);
    const parsed = parseReportFilters(query, sinceLaunchWindow(now));
    if (!parsed.ok) return invalid(res, parsed.errors);

    const overview = await buildGmOverview(ctx.client, parsed.value, now);
    const table = buildExportTable(overview, options.value.dataset);
    const { format } = options.value;
    const stem = `sendo-eod-${table.dataset}-${parsed.value.from}-to-${parsed.value.to}`;

    // Audit line without personal data: who exported what, for which range and how many rows.
    console.info('[eod] GM export', {
      userId: ctx.userId,
      dataset: table.dataset,
      format,
      from: parsed.value.from,
      to: parsed.value.to,
      rows: table.rows.length,
    });

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${stem}.csv"`);
      res.send(toCsv(table.headers, table.rows));
      return;
    }

    const pdf = await renderPdf(table);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${stem}.pdf"`);
    res.send(pdf);
  }),
);
// ---------------------------------------------------------------------------------------------
// GM: view and correct any roster member's employee report (migration 0009). Reads need super-admin
// access; writes need the GM. The database enforces both, and the floor and window rules are checked here too.
// ---------------------------------------------------------------------------------------------

eodRouter.get(
  '/gm/people/:userId/pulses/:date',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const userId = validateWith<string>(guidParam, paramOf(req, 'userId'));
    if (!userId.ok) return invalid(res, userId.errors);
    const date = validateWith<string>(reportingDateParam, paramOf(req, 'date'));
    if (!date.ok) return invalid(res, date.errors);

    const member = await loadRosterMember(ctx.client, userId.value);
    if (!member) throw new EodHttpError(404, 'That person is not on the EOD roster.');
    const now = new Date();
    const pulse = await withPulseAuditName(ctx.client, await getPulseForUser(ctx.client, userId.value, date.value));
    const editEvents = await listReportEdits(ctx.client, {
      kind: 'daily_pulse',
      subjectUserId: userId.value,
      reportKey: date.value,
    });
    res.json({
      success: true,
      data: {
        member,
        reportDate: date.value,
        pulse,
        editableReason: pulseDateProblem(date.value, now, { gm: true }),
        editEvents,
      },
    });
  }),
);

eodRouter.put(
  '/gm/people/:userId/pulses/:date',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const userId = validateWith<string>(guidParam, paramOf(req, 'userId'));
    if (!userId.ok) return invalid(res, userId.errors);
    const date = validateWith<string>(reportingDateParam, paramOf(req, 'date'));
    if (!date.ok) return invalid(res, date.errors);
    const reasoned = takeGmEditReason(req.body);
    if (!reasoned.ok) return invalid(res, reasoned.errors);

    const member = await loadRosterMember(ctx.client, userId.value);
    if (!member || !member.active) throw new EodHttpError(404, 'That person is not an active EOD team member.');
    const schema = member.pulse_role === 'city_admin' ? cityAdminPulseSchema : engineerPulseSchema;
    const body = validateWith<CityAdminPulseValues | EngineerPulseValues>(schema, reasoned.rest);
    if (!body.ok) return invalid(res, body.errors);

    assertReportingDateAllowed(date.value, new Date(), { gm: true });
    if (member.pulse_role === 'city_admin') {
      const cityValues = body.value as CityAdminPulseValues;
      await assertVerifiedSignupIds(ctx.client, {
        merchantIds: cityValues.merchant_signed_up_ids,
        courierIds: cityValues.courier_recruited_ids,
        createdOn: date.value,
        city: member.city,
      });
    }
    const existing = await getPulseForUser(ctx.client, userId.value, date.value);
    const pulse = await withPulseAuditName(
      ctx.client,
      await upsertOwnPulse(ctx.client, {
        userId: userId.value,
        reportDate: date.value,
        values: body.value,
      }),
    );
    await logReportEdit(ctx.client, {
      kind: 'daily_pulse',
      subjectUserId: userId.value,
      reportKey: date.value,
      action: existing ? 'update' : 'create',
      reason: reasoned.reason,
      actorUserId: ctx.userId,
    });
    res.json({ success: true, data: pulse });
  }),
);

eodRouter.patch(
  '/gm/people/:userId/pulses/:date/gm-note',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const userId = validateWith<string>(guidParam, paramOf(req, 'userId'));
    if (!userId.ok) return invalid(res, userId.errors);
    const date = validateWith<string>(reportingDateParam, paramOf(req, 'date'));
    if (!date.ok) return invalid(res, date.errors);
    const body = validateWith<{ gm_note: string | null }>(gmNoteSchema, req.body);
    if (!body.ok) return invalid(res, body.errors);

    const member = await loadRosterMember(ctx.client, userId.value);
    if (!member) throw new EodHttpError(404, 'That person is not on the EOD roster.');
    const pulse = await withPulseAuditName(
      ctx.client,
      await setPulseGmNote(ctx.client, {
        userId: userId.value,
        reportDate: date.value,
        gmNote: body.value.gm_note,
      }),
    );
    res.json({ success: true, data: pulse });
  }),
);

eodRouter.get(
  '/gm/people/:userId/weekly/:weekStart',
  handle(async (req, res) => {
    const ctx = getEod(res);
    const userId = validateWith<string>(guidParam, paramOf(req, 'userId'));
    if (!userId.ok) return invalid(res, userId.errors);
    const week = validateWith<string>(weekStartParam, paramOf(req, 'weekStart'));
    if (!week.ok) return invalid(res, week.errors);

    const member = await loadRosterMember(ctx.client, userId.value);
    if (!member) throw new EodHttpError(404, 'That person is not on the EOD roster.');
    const reportRaw = await getWeeklyReportForUser(ctx.client, userId.value, week.value);
    const report = reportRaw ? (await withWeeklyAuditNames(ctx.client, [reportRaw]))[0] ?? reportRaw : null;
    const weekEnd = saturdayOf(week.value);
    const dailyEntries = await withPulseAuditNames(
      ctx.client,
      await listPulsesForUser(ctx.client, userId.value, week.value, weekEnd),
    );
    const editEvents = await listReportEdits(ctx.client, {
      kind: 'weekly_report',
      subjectUserId: userId.value,
      reportKey: week.value,
    });
    res.json({
      success: true,
      data: {
        member,
        weekStart: week.value,
        report,
        dailyEntries,
        editableReason: weekProblem(week.value, new Date(), { gm: true }),
        editEvents,
      },
    });
  }),
);

eodRouter.patch(
  '/gm/people/:userId/weekly/:weekStart/gm-note',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const userId = validateWith<string>(guidParam, paramOf(req, 'userId'));
    if (!userId.ok) return invalid(res, userId.errors);
    const week = validateWith<string>(weekStartParam, paramOf(req, 'weekStart'));
    if (!week.ok) return invalid(res, week.errors);
    const body = validateWith<{ gm_note: string | null }>(gmNoteSchema, req.body);
    if (!body.ok) return invalid(res, body.errors);

    const member = await loadRosterMember(ctx.client, userId.value);
    if (!member) throw new EodHttpError(404, 'That person is not on the EOD roster.');
    const reportRaw = await setWeeklyGmNote(ctx.client, {
      userId: userId.value,
      weekStart: week.value,
      gmNote: body.value.gm_note,
    });
    const report = (await withWeeklyAuditNames(ctx.client, [reportRaw]))[0] ?? reportRaw;
    res.json({ success: true, data: report });
  }),
);

eodRouter.put(
  '/gm/people/:userId/weekly/:weekStart',
  requireGm,
  handle(async (req, res) => {
    const ctx = getEod(res);
    const userId = validateWith<string>(guidParam, paramOf(req, 'userId'));
    if (!userId.ok) return invalid(res, userId.errors);
    const week = validateWith<string>(weekStartParam, paramOf(req, 'weekStart'));
    if (!week.ok) return invalid(res, week.errors);
    const reasoned = takeGmEditReason(req.body);
    if (!reasoned.ok) return invalid(res, reasoned.errors);

    const member = await loadRosterMember(ctx.client, userId.value);
    if (!member || !member.active) throw new EodHttpError(404, 'That person is not an active EOD team member.');
    const schema = member.pulse_role === 'city_admin' ? cityAdminWeeklySchema : engineerWeeklySchema;
    const body = validateWith<Record<string, unknown> & { version?: number; status: 'draft' | 'submitted' }>(
      schema,
      reasoned.rest,
    );
    if (!body.ok) return invalid(res, body.errors);

    assertWeekAllowed(week.value, new Date(), { gm: true });
    const existing = await getWeeklyReportForUser(ctx.client, userId.value, week.value);
    const { version, ...fields } = body.value;
    const report = await saveOwnWeeklyReport(ctx.client, {
      userId: userId.value,
      weekStart: week.value,
      fields,
      expectedVersion: version,
    });
    await logReportEdit(ctx.client, {
      kind: 'weekly_report',
      subjectUserId: userId.value,
      reportKey: week.value,
      action: existing ? 'update' : 'create',
      reason: reasoned.reason,
      actorUserId: ctx.userId,
    });
    res.json({ success: true, data: report });
  }),
);