import { supabase } from '../../config/supabase';
import { checkSignoff, normalizeStateKey, type Approver, type SignoffResult } from '../../common/utils/citySignoff';
import { type AuditActor, requireAuditReason, writeAuditLog } from './admin.audit';

type Result = { success: boolean; message?: string; data?: any; statusCode?: number };

const fullName = (u: any) => [u?.first_name, u?.last_name].filter(Boolean).join(' ').trim() || u?.email || 'Unknown';

/**
 * City admins are the admins on the ground in each state. A payout needs a super admin and the city admin for the
 * payee's state to sign off together (see citySignoff.ts for the exact rule).
 */
export class CityAdminService {
    async list(): Promise<Result> {
        const { data, error } = await supabase.from('city_admins').select('state, admin_user_id').order('state');
        if (error) return { success: false, message: error.message };
        const ids = [...new Set((data || []).map((r: any) => r.admin_user_id))];
        const { data: users } = ids.length
            ? await supabase.from('users').select('id, first_name, last_name, email').in('id', ids)
            : { data: [] as any[] };
        const nameBy = new Map<string, string>((users || []).map((u: any) => [u.id, fullName(u)]));
        const byState = new Map<string, { state: string; admins: { id: string; name: string }[] }>();
        for (const r of (data || []) as any[]) {
            const key = normalizeStateKey(r.state);
            const entry = byState.get(key) || { state: r.state, admins: [] as { id: string; name: string }[] };
            entry.admins.push({ id: r.admin_user_id, name: nameBy.get(r.admin_user_id) || 'Unknown' });
            byState.set(key, entry);
        }
        return { success: true, data: [...byState.values()] };
    }

    /** Replace the city admins for one state. An empty list clears it. Super admins only. */
    async setForState(state: string, adminIds: string[], audit: { actor: AuditActor; reason: string }): Promise<Result> {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)', statusCode: 400 };

        const { data: actorRow } = await supabase.from('users').select('is_super_admin').eq('id', audit.actor.id).maybeSingle();
        if (!actorRow?.is_super_admin) {
            return { success: false, message: 'Only a super admin can change city admins', statusCode: 403 };
        }

        const cleanState = String(state || '').trim().replace(/\s+state$/i, '').replace(/[%_]/g, '');
        if (!cleanState) return { success: false, message: 'State is required', statusCode: 400 };

        const ids = [...new Set(adminIds.map(String).filter(Boolean))];
        if (ids.length) {
            const { data: found } = await supabase.from('users').select('id').in('id', ids).eq('is_admin', true);
            if ((found || []).length !== ids.length) {
                return { success: false, message: 'Every city admin must be an admin', statusCode: 400 };
            }
        }

        const { data: before } = await supabase.from('city_admins').select('state, admin_user_id');
        const beforeIds = (before || [])
            .filter((r: any) => normalizeStateKey(r.state) === normalizeStateKey(cleanState))
            .map((r: any) => r.admin_user_id);

        const { error: delErr } = await supabase.from('city_admins').delete().ilike('state', cleanState);
        if (delErr) return { success: false, message: delErr.message, statusCode: 500 };
        if (ids.length) {
            const { error } = await supabase
                .from('city_admins')
                .insert(ids.map((id) => ({ state: cleanState, admin_user_id: id, created_by: audit.actor.id })));
            if (error) return { success: false, message: error.message, statusCode: 500 };
        }

        await writeAuditLog({
            action: 'update',
            entityType: 'city_admins',
            entityId: cleanState,
            entityLabel: `City admins for ${cleanState}`,
            reason,
            before: { admin_ids: beforeIds },
            after: { admin_ids: ids },
            actor: audit.actor,
        }).catch(() => undefined);

        return { success: true, message: ids.length ? `City admins for ${cleanState} updated` : `City admins for ${cleanState} cleared` };
    }

    /** Where this payee operates. Stores use their own state; riders use the state of their latest delivery. */
    async payeeState(kind: 'store' | 'courier', row: any): Promise<string | null> {
        let merchantId: string | null = kind === 'store' ? row.merchant_id || null : null;
        if (kind === 'courier' && row.courier_id) {
            const { data: order } = await supabase
                .from('orders')
                .select('merchant_id')
                .eq('courier_id', row.courier_id)
                .not('merchant_id', 'is', null)
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle();
            merchantId = order?.merchant_id || null;
        }
        if (!merchantId) return null;
        const { data: m } = await supabase.from('merchants').select('state').eq('id', merchantId).maybeSingle();
        const state = String(m?.state || '').trim();
        return state || null;
    }

    private async approvers(ids: string[]): Promise<{ list: Approver[]; assigned: Set<string> }> {
        const unique = [...new Set(ids.filter(Boolean))];
        const [{ data: users }, { data: rows }] = await Promise.all([
            supabase.from('users').select('id, is_super_admin').in('id', unique),
            supabase.from('city_admins').select('state, admin_user_id'),
        ]);
        const assigned = new Set<string>((rows || []).map((r: any) => normalizeStateKey(r.state)));
        const list = unique.map((id) => ({
            id,
            isSuperAdmin: Boolean((users || []).find((u: any) => u.id === id)?.is_super_admin),
            cityStates: (rows || []).filter((r: any) => r.admin_user_id === id).map((r: any) => normalizeStateKey(r.state)),
        }));
        return { list, assigned };
    }

    /** Check whether this approver may give the next approval on a withdrawal. */
    async checkWithdrawalSignoff(kind: 'store' | 'courier', row: any, approverId: string, firstApproverId?: string | null): Promise<SignoffResult> {
        const state = await this.payeeState(kind, row);
        const { list, assigned } = await this.approvers([approverId, firstApproverId || '']);
        const approver = list.find((a) => a.id === approverId);
        if (!approver) return { ok: false, message: 'Approver not found' };
        return checkSignoff({
            state,
            stateHasCityAdmin: state ? assigned.has(normalizeStateKey(state)) : false,
            first: firstApproverId ? list.find((a) => a.id === firstApproverId) || null : null,
            approver,
        });
    }
}

export const cityAdminService = new CityAdminService();
