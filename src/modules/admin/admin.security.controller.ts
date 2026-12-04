import type { Response } from 'express';
import { supabase } from '../../config/supabase';
import type { AuthRequest } from '../../common/middleware/auth.middleware';
import {
    ADMIN_ROLES,
    PERMISSIONS,
    RBAC_SETTINGS_KEY,
    ROLE_LABELS,
    clearAccessCaches,
    getAdminAccess,
    getRolePermissions,
    isAdminRole,
    isPermission,
    listAdminSessions,
    revokeAdminSession,
    revokeAdminSessions,
} from '../../common/security/adminAccess';
import { requireCudAudit, writeAuditLog } from './admin.audit';

const isUuid = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** Sessions, roles and permissions: the server side of admin access control. */
export class AdminSecurityController {
    /** The caller's own live sessions, with the current one marked. */
    async listMySessions(req: AuthRequest, res: Response) {
        const userId = req.user?.id ? String(req.user.id) : '';
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const result = await listAdminSessions(userId);
        if (!result.ok) return res.status(500).json({ success: false, message: result.message });

        const currentId = req.user?.sessionId ? String(req.user.sessionId) : null;
        return res.json({
            success: true,
            data: result.data.map((s) => ({ ...s, current: s.id === currentId })),
        });
    }

    /** Signs out one of the caller's own sessions. */
    async revokeMySession(req: AuthRequest, res: Response) {
        const userId = req.user?.id ? String(req.user.id) : '';
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const sessionId = String(req.params.id || '');
        if (!isUuid(sessionId)) return res.status(400).json({ success: false, message: 'Invalid session id' });

        const mine = await listAdminSessions(userId);
        if (!mine.ok) return res.status(500).json({ success: false, message: mine.message });
        if (!mine.data.some((s) => s.id === sessionId)) {
            return res.status(404).json({ success: false, message: 'Session not found' });
        }

        const result = await revokeAdminSession(sessionId, { reason: 'Signed out from another device', revokedBy: userId });
        if (!result.ok) return res.status(500).json({ success: false, message: result.message });
        return res.json({ success: true, message: 'Session signed out' });
    }

    /** Signs the caller out everywhere except the browser they are using. */
    async revokeMyOtherSessions(req: AuthRequest, res: Response) {
        const userId = req.user?.id ? String(req.user.id) : '';
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        const result = await revokeAdminSessions(userId, {
            exceptSessionId: req.user?.sessionId ? String(req.user.sessionId) : undefined,
            reason: 'Signed out of all other devices',
            revokedBy: userId,
        });
        if (!result.ok) return res.status(500).json({ success: false, message: result.message });
        return res.json({ success: true, message: `Signed out of ${result.revoked} other session(s)`, data: { revoked: result.revoked } });
    }

    /** Super admin: end every live session of an employee. */
    async revokeEmployeeSessions(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });

        const targetId = String(req.params.id || '');
        if (!isUuid(targetId)) return res.status(400).json({ success: false, message: 'Invalid employee id' });

        const { data: target } = await supabase
            .from('users')
            .select('id, email')
            .eq('id', targetId)
            .eq('is_admin', true)
            .maybeSingle();
        if (!target) return res.status(404).json({ success: false, message: 'Employee not found' });

        const result = await revokeAdminSessions(targetId, {
            reason: `Ended by a super admin: ${audit.reason}`,
            revokedBy: audit.actor.id,
        });
        if (!result.ok) return res.status(500).json({ success: false, message: result.message });

        await writeAuditLog({
            action: 'update',
            entityType: 'admin_sessions',
            entityId: targetId,
            entityLabel: target.email,
            reason: audit.reason,
            after: { revoked_sessions: result.revoked },
            actor: audit.actor,
        });
        return res.json({ success: true, message: `Ended ${result.revoked} session(s)`, data: { revoked: result.revoked } });
    }

    /** Roles, what each allows, and what the caller can do. */
    async getRbac(req: AuthRequest, res: Response) {
        const userId = req.user?.id ? String(req.user.id) : '';
        if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });

        try {
            const [byRole, me] = await Promise.all([getRolePermissions(), getAdminAccess(userId)]);
            return res.json({
                success: true,
                data: {
                    roles: ADMIN_ROLES.map((role) => ({
                        role,
                        label: ROLE_LABELS[role],
                        permissions: byRole[role],
                    })),
                    permissions: PERMISSIONS,
                    me: {
                        is_super_admin: me.isSuperAdmin,
                        admin_role: me.role,
                        permissions: Array.from(me.permissions),
                    },
                },
            });
        } catch (err) {
            return res.status(500).json({ success: false, message: (err as Error).message });
        }
    }

    /** Super admin: change what a role is allowed to do. */
    async updateRolePermissions(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });

        const role = String(req.params.role || '');
        if (!isAdminRole(role)) return res.status(400).json({ success: false, message: 'Unknown role' });

        const requested = req.body?.permissions;
        if (!Array.isArray(requested) || !requested.every(isPermission)) {
            return res.status(400).json({ success: false, message: 'permissions must be a list of known permissions' });
        }
        const permissions = Array.from(new Set(requested));

        const before = await getRolePermissions();

        const { data: existing } = await supabase
            .from('admin_settings')
            .select('value')
            .eq('key', RBAC_SETTINGS_KEY)
            .maybeSingle();
        const current = existing?.value && typeof existing.value === 'object' ? existing.value : {};

        const { error } = await supabase
            .from('admin_settings')
            .upsert([{ key: RBAC_SETTINGS_KEY, value: { ...current, [role]: permissions }, updated_at: new Date().toISOString() }], {
                onConflict: 'key',
            });
        if (error) return res.status(500).json({ success: false, message: error.message });
        clearAccessCaches();

        await writeAuditLog({
            action: 'update',
            entityType: 'admin_role',
            entityId: role,
            entityLabel: ROLE_LABELS[role],
            reason: audit.reason,
            before: { permissions: before[role] },
            after: { permissions },
            actor: audit.actor,
        });
        return res.json({ success: true, message: 'Role updated', data: { role, permissions } });
    }

    /** Super admin: give an employee a role, or clear it (an employee with no role keeps full admin access). */
    async setEmployeeRole(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });

        const targetId = String(req.params.id || '');
        if (!isUuid(targetId)) return res.status(400).json({ success: false, message: 'Invalid employee id' });

        const raw = req.body?.admin_role;
        const nextRole = raw === null || raw === '' || raw === undefined ? null : raw;
        if (nextRole !== null && !isAdminRole(nextRole)) {
            return res.status(400).json({ success: false, message: 'Unknown role' });
        }

        const { data: target } = await supabase
            .from('users')
            .select('id, email, is_admin, is_super_admin, admin_role')
            .eq('id', targetId)
            .eq('is_admin', true)
            .maybeSingle();
        if (!target) return res.status(404).json({ success: false, message: 'Employee not found' });
        if (target.is_super_admin) {
            return res.status(400).json({ success: false, message: 'Super admins already have every permission' });
        }

        const { error } = await supabase.from('users').update({ admin_role: nextRole }).eq('id', targetId);
        if (error) return res.status(500).json({ success: false, message: error.message });
        clearAccessCaches();

        await writeAuditLog({
            action: 'update',
            entityType: 'employee_role',
            entityId: targetId,
            entityLabel: target.email,
            reason: audit.reason,
            before: { admin_role: target.admin_role ?? null },
            after: { admin_role: nextRole },
            actor: audit.actor,
        });
        return res.json({ success: true, message: 'Role updated', data: { id: targetId, admin_role: nextRole } });
    }
}
