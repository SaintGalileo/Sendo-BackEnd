/**
 * Per-request context for the EOD module.
 *
 * Runs after authMiddleware and roleMiddleware(['admin', 'super_admin']). It builds a
 * user-scoped Supabase client from the verified session, so every query runs as the caller and
 * RLS applies. The gates below are a fast, clear first check; the database policies remain the
 * real control, so a bypassed gate still cannot read or write another person's rows.
 */
import type { NextFunction, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { AuthRequest } from '../../common/middleware/auth.middleware';
import type { City, PulseRole } from './eod.constants';
import { EodHttpError, toEodError } from './eod.errors';
import { createUserScopedClient, EodConfigError } from './scopedSupabase';

export interface TeamMemberRecord {
  id: string;
  user_id: string;
  pulse_role: PulseRole;
  city: City | null;
  display_name: string;
  active: boolean;
}

export interface EodLocals {
  userId: string;
  roles: string[];
  client: SupabaseClient;
  team: TeamMemberRecord | null;
}

export function getEod(res: Response): EodLocals {
  const ctx = res.locals.eod as EodLocals | undefined;
  if (!ctx) throw new Error('EOD context is missing. Mount eodContext before EOD routes.');
  return ctx;
}

/** Writes an EOD error as JSON. Unknown errors are logged server-side and returned generically. */
export function respondWithError(res: Response, err: unknown): Response {
  if (err instanceof EodHttpError) {
    return res.status(err.status).json({
      success: false,
      message: err.message,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
  }
  const mapped = toEodError(err);
  return res.status(mapped.status).json({ success: false, message: mapped.message });
}

/** Wraps an async route handler so thrown errors reach respondWithError. */
export function handle(
  fn: (req: Request, res: Response) => Promise<unknown>,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      respondWithError(res, err);
    }
  };
}

/** Wraps an async gate: calls next() when the check passes, responds with the error otherwise. */
function guard(
  check: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    try {
      await check(req, res);
    } catch (err) {
      respondWithError(res, err);
      return;
    }
    next();
  };
}

export function eodContext(req: Request, res: Response, next: NextFunction): void {
  const user = (req as AuthRequest).user as { id?: unknown; roles?: unknown; role?: unknown } | undefined;
  if (!user || typeof user.id !== 'string' || !user.id) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }

  try {
    const roles = Array.isArray(user.roles)
      ? user.roles.filter((r): r is string => typeof r === 'string')
      : typeof user.role === 'string'
        ? [user.role]
        : [];
    const locals: EodLocals = {
      userId: user.id,
      roles,
      client: createUserScopedClient(user.id),
      team: null,
    };
    res.locals.eod = locals;
    next();
  } catch (err) {
    if (err instanceof EodConfigError) {
      console.error('[eod] configuration error:', err.message);
      res.status(503).json({ success: false, message: 'Reporting is not configured on this server.' });
      return;
    }
    next(err);
  }
}

/** The caller must be an active person on the roster (City Admin or Engineer). */
export const requireTeamMember = guard(async (_req, res) => {
  const ctx = getEod(res);
  const { data, error } = await ctx.client
    .from('team_members')
    .select('id, user_id, pulse_role, city, display_name, active')
    .eq('user_id', ctx.userId)
    .maybeSingle();
  if (error) throw toEodError(error);
  if (!data || !(data as TeamMemberRecord).active) {
    throw new EodHttpError(403, 'EOD reporting is only for the City Admins and Engineer on the team.');
  }
  ctx.team = data as TeamMemberRecord;
  res.locals.teamMember = ctx.team;
});

/**
 * Read access to EOD data (GM, Engineer, CEO, CTO). Requires the super_admin claim and the
 * database's is_eod_reader() answer. Both must agree, so a stale token alone is not enough.
 */
export const requireEodReader = guard(async (_req, res) => {
  const ctx = getEod(res);
  if (!ctx.roles.includes('super_admin')) {
    throw new EodHttpError(403, 'EOD reporting is restricted to super admins.');
  }
  const { data, error } = await ctx.client.rpc('is_eod_reader');
  if (error) throw toEodError(error);
  if (data !== true) {
    throw new EodHttpError(403, 'EOD reporting is restricted to super admins.');
  }
});

/**
 * Write access to GM-only actions (priorities, roster, employee report edits). Requires the
 * super_admin claim and the database's own is_gm() answer. Both must agree.
 */
export const requireGm = guard(async (_req, res) => {
  const ctx = getEod(res);
  if (!ctx.roles.includes('super_admin')) {
    throw new EodHttpError(403, 'GM access is restricted.');
  }
  const { data, error } = await ctx.client.rpc('is_gm');
  if (error) throw toEodError(error);
  if (data !== true) {
    throw new EodHttpError(403, 'GM access is restricted.');
  }
});
