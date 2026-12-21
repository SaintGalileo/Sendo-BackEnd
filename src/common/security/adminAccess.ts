import type { NextFunction, Response } from 'express';
import { supabase } from '../../config/supabase';
import type { AuthRequest } from '../middleware/auth.middleware';

/**
 * Admin access control that is checked on the server for every request:
 *  - sessions: a signed token is only honoured while its row in admin_sessions is live, so it can be revoked early.
 *  - roles: permissions come from a role on users.admin_role, with optional overrides in admin_settings.
 *
 * Results are cached for a few seconds so a busy dashboard does not turn into a database query per request.
 */

export const ADMIN_ROLES = ['finance_approver', 'verification_officer', 'operations_admin', 'support_admin'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const PERMISSIONS = [
    'finance.view',
    'finance.approve',
    'verification.manage',
    'stores.manage',
    'operations.manage',
    'support.manage',
    'catalog.manage',
    'settings.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_LABELS: Record<AdminRole, string> = {
    finance_approver: 'Finance Approver',
    verification_officer: 'Verification Officer',
    operations_admin: 'Operations Admin',
    support_admin: 'Support Admin',
};

export const DEFAULT_ROLE_PERMISSIONS: Record<AdminRole, Permission[]> = {
    finance_approver: ['finance.view', 'finance.approve'],
    verification_officer: ['verification.manage', 'stores.manage'],
    operations_admin: ['operations.manage', 'stores.manage', 'catalog.manage', 'settings.manage', 'finance.view'],
    support_admin: ['support.manage'],
};

export const RBAC_SETTINGS_KEY = 'rbac.roles';

const CACHE_TTL_MS = 15_000;
const TOUCH_INTERVAL_MS = 60_000;

type Cached<T> = { value: T; at: number };

const sessionCache = new Map<string, Cached<SessionState>>();
const accessCache = new Map<string, Cached<AdminAccess>>();
const lastTouch = new Map<string, number>();
let overridesCache: Cached<Partial<Record<AdminRole, Permission[]>>> | null = null;

type SessionState = 'active' | 'inactive';

export type AdminAccess = {
    isAdmin: boolean;
    isSuperAdmin: boolean;
    role: AdminRole | null;
    permissions: Set<Permission>;
};

const isFresh = (at: number) => Date.now() - at < CACHE_TTL_MS;

export const isAdminRole = (value: unknown): value is AdminRole =>
    typeof value === 'string' && (ADMIN_ROLES as readonly string[]).includes(value);

export const isPermission = (value: unknown): value is Permission =>
    typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value);

async function loadRoleOverrides(): Promise<Partial<Record<AdminRole, Permission[]>>> {
    if (overridesCache && isFresh(overridesCache.at)) return overridesCache.value;

    const overrides: Partial<Record<AdminRole, Permission[]>> = {};
    const { data } = await supabase.from('admin_settings').select('value').eq('key', RBAC_SETTINGS_KEY).maybeSingle();
    const raw = data?.value;
    if (raw && typeof raw === 'object') {
        for (const role of ADMIN_ROLES) {
            const list = (raw as Record<string, unknown>)[role];
            if (Array.isArray(list)) overrides[role] = list.filter(isPermission);
        }
    }
    overridesCache = { value: overrides, at: Date.now() };
    return overrides;
}

/** The permissions a role currently grants: the saved override if there is one, otherwise the built-in default. */
export async function getRolePermissions(): Promise<Record<AdminRole, Permission[]>> {
    const overrides = await loadRoleOverrides();
    const result = {} as Record<AdminRole, Permission[]>;
    for (const role of ADMIN_ROLES) result[role] = overrides[role] ?? DEFAULT_ROLE_PERMISSIONS[role];
    return result;
}

export function clearAccessCaches() {
    sessionCache.clear();
    accessCache.clear();
    overridesCache = null;
}

export async function getAdminAccess(userId: string): Promise<AdminAccess> {
    const cached = accessCache.get(userId);
    if (cached && isFresh(cached.at)) return cached.value;

    const { data, error } = await supabase
        .from('users')
        .select('is_admin, is_super_admin, admin_role')
        .eq('id', userId)
        .maybeSingle();
    if (error) throw new Error(error.message);

    const isAdmin = Boolean(data?.is_admin);
    const isSuperAdmin = isAdmin && Boolean(data?.is_super_admin);
    const role = isAdminRole(data?.admin_role) ? data!.admin_role : null;

    let permissions: Set<Permission>;
    if (isSuperAdmin || (isAdmin && !role)) {
        // Super admins hold everything. An admin with no role keeps today's access until one is assigned.
        permissions = new Set(PERMISSIONS);
    } else if (isAdmin && role) {
        const byRole = await getRolePermissions();
        permissions = new Set(byRole[role]);
    } else {
        permissions = new Set();
    }

    const value: AdminAccess = { isAdmin, isSuperAdmin, role, permissions };
    accessCache.set(userId, { value, at: Date.now() });
    return value;
}

/**
 * True while the session row exists, belongs to the user, is not revoked or expired, and the user is still an admin.
 * Throws when the database cannot be reached so the caller can fail closed.
 */
export async function isAdminSessionActive(sessionId: string, userId: string): Promise<boolean> {
    const cached = sessionCache.get(sessionId);
    if (cached && isFresh(cached.at)) return cached.value === 'active';

    const { data, error } = await supabase
        .from('admin_sessions')
        .select('user_id, revoked_at, expires_at')
        .eq('id', sessionId)
        .maybeSingle();
    if (error) throw new Error(error.message);

    let active =
        !!data &&
        data.user_id === userId &&
        !data.revoked_at &&
        new Date(data.expires_at).getTime() > Date.now();

    if (active) {
        const access = await getAdminAccess(userId);
        active = access.isAdmin;
    }

    sessionCache.set(sessionId, { value: active ? 'active' : 'inactive', at: Date.now() });

    if (active && Date.now() - (lastTouch.get(sessionId) ?? 0) > TOUCH_INTERVAL_MS) {
        lastTouch.set(sessionId, Date.now());
        void supabase
            .from('admin_sessions')
            .update({ last_seen_at: new Date().toISOString() })
            .eq('id', sessionId)
            .then(() => undefined);
    }
    return active;
}

export async function createAdminSession(input: {
    id: string;
    userId: string;
    expiresAt: Date;
    device?: string | null;
    userAgent?: string | null;
    ip?: string | null;
}): Promise<{ ok: boolean; message?: string }> {
    const { error } = await supabase.from('admin_sessions').insert([
        {
            id: input.id,
            user_id: input.userId,
            expires_at: input.expiresAt.toISOString(),
            device: input.device ?? null,
            user_agent: input.userAgent ?? null,
            ip: input.ip ?? null,
            last_seen_at: new Date().toISOString(),
        },
    ]);
    if (error) return { ok: false, message: error.message };
    return { ok: true };
}

/** Revokes every live session for a user, optionally keeping one (for example the one making the request). */
export async function revokeAdminSessions(
    userId: string,
    options: { exceptSessionId?: string; reason: string; revokedBy?: string | null },
): Promise<{ ok: boolean; revoked: number; message?: string }> {
    let query = supabase
        .from('admin_sessions')
        .update({
            revoked_at: new Date().toISOString(),
            revoked_reason: options.reason,
            revoked_by: options.revokedBy ?? null,
        })
        .eq('user_id', userId)
        .is('revoked_at', null);
    if (options.exceptSessionId) query = query.neq('id', options.exceptSessionId);

    const { data, error } = await query.select('id');
    sessionCache.clear();
    if (error) return { ok: false, revoked: 0, message: error.message };
    return { ok: true, revoked: data?.length ?? 0 };
}

export async function revokeAdminSession(
    sessionId: string,
    options: { reason: string; revokedBy?: string | null },
): Promise<{ ok: boolean; message?: string }> {
    const { error } = await supabase
        .from('admin_sessions')
        .update({
            revoked_at: new Date().toISOString(),
            revoked_reason: options.reason,
            revoked_by: options.revokedBy ?? null,
        })
        .eq('id', sessionId)
        .is('revoked_at', null);
    sessionCache.delete(sessionId);
    if (error) return { ok: false, message: error.message };
    return { ok: true };
}

export async function listAdminSessions(userId: string) {
    const { data, error } = await supabase
        .from('admin_sessions')
        .select('id, device, user_agent, ip, created_at, expires_at, last_seen_at')
        .eq('user_id', userId)
        .is('revoked_at', null)
        .gt('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false });
    if (error) return { ok: false as const, message: error.message, data: [] };
    return { ok: true as const, data: data ?? [] };
}

/** Routes the permission gate protects. Reads are open to every admin unless a rule lists `read`. */
type GateRule = { test: RegExp; read?: Permission[]; write?: Permission[] };

const GATE_RULES: GateRule[] = [
    { test: /^\/transactions(\/|$)/, read: ['finance.view'], write: ['finance.approve'] },
    { test: /^\/refunds(\/|$)/, write: ['finance.approve'] },
    { test: /^\/bank-changes(\/|$)/, write: ['verification.manage'] },
    { test: /^\/kyc(\/|$)/, write: ['verification.manage'] },
    { test: /^\/stores\/[^/]+\/status$/, write: ['verification.manage'] },
    { test: /^\/stores(\/|$)/, write: ['stores.manage'] },
    { test: /^\/store-employees(\/|$)/, write: ['stores.manage', 'operations.manage'] },
    { test: /^\/orders(\/|$)/, write: ['operations.manage', 'support.manage'] },
    { test: /^\/dispatch(\/|$)/, write: ['operations.manage'] },
    { test: /^\/couriers(\/|$)/, write: ['operations.manage', 'verification.manage'] },
    { test: /^\/customers(\/|$)/, write: ['support.manage', 'operations.manage'] },
    { test: /^\/messages(\/|$)/, write: ['support.manage', 'operations.manage'] },
    {
        test: /^\/(categories|items|attributes|units|promotions|campaigns|advertisements|flash-sales|banners|notifications|coupons)(\/|$)/,
        write: ['catalog.manage'],
    },
    // Delivery fee config (incl. pickup-leg flat fallback) is editable by any signed-in admin.
    // Zones / settings / utility still need settings.manage for writes.
    { test: /^\/(settings|zones|utility)(\/|$)/, write: ['settings.manage'] },
    { test: /^\/rental(\/|$)/, write: ['operations.manage'] },
];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function deny(res: Response, message: string) {
    return res.status(403).json({ success: false, message });
}

/** Mounted once on the admin router. Applies the table above using the caller's live role. */
export async function adminPermissionGate(req: AuthRequest, res: Response, next: NextFunction) {
    const rule = GATE_RULES.find((r) => r.test.test(req.path));
    if (!rule) return next();

    const needed = READ_METHODS.has(req.method) ? rule.read : rule.write;
    if (!needed || needed.length === 0) return next();

    const userId = req.user?.id ? String(req.user.id) : '';
    if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    try {
        const access = await getAdminAccess(userId);
        if (needed.some((p) => access.permissions.has(p))) return next();
        return deny(res, 'Forbidden: your admin role does not allow this action');
    } catch (err) {
        console.error('[RBAC] Could not check permissions:', (err as Error).message);
        return res.status(503).json({ success: false, message: 'Could not verify your permissions. Try again.' });
    }
}
