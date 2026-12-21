import { supabase } from '../../config/supabase';
import { firstError, parseCouponInput } from '../../common/utils/promotionInput';
import { type AuditActor, requireAuditReason, sanitizeForAudit, writeAuditLog } from './admin.audit';

type Audit = { actor: AuditActor; reason: string };

export class AdminCouponsService {
    async listCoupons(page = 1, limit = 20) {
        const offset = (page - 1) * limit;

        const { data, error, count } = await supabase
            .from('coupons')
            .select('*', { count: 'exact' })
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) return { success: false, message: error.message, data: null };

        return {
            success: true,
            data,
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        };
    }

    async getCoupon(id: string) {
        const { data, error } = await supabase.from('coupons').select('*').eq('id', id).maybeSingle();
        if (error) return { success: false, message: error.message, data: null };
        if (!data) return { success: false, message: 'Coupon not found', data: null };
        return { success: true, data };
    }

    private async codeTaken(code: string, exceptId?: string) {
        let query = supabase.from('coupons').select('id').eq('code', code).limit(1);
        if (exceptId) query = query.neq('id', exceptId);
        const { data } = await query;
        return Boolean(data && data.length > 0);
    }

    async createCoupon(couponData: Record<string, any>, audit: Audit) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const parsed = parseCouponInput(couponData);
        if (!parsed.ok) return { success: false, message: firstError(parsed.errors), errors: parsed.errors };

        if (await this.codeTaken(parsed.value.code!)) {
            return { success: false, message: 'A coupon with this code already exists' };
        }

        const { data, error } = await supabase
            .from('coupons')
            .insert([{ is_active: true, ...parsed.value }])
            .select()
            .single();

        if (error) return { success: false, message: error.message };
        await writeAuditLog({
            action: 'create',
            entityType: 'coupon',
            entityId: data.id,
            entityLabel: data.code,
            reason,
            after: sanitizeForAudit(data),
            actor: audit.actor,
        });
        return { success: true, message: 'Coupon created', data };
    }

    async updateCoupon(id: string, updates: Record<string, any>, audit: Audit) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const { data: existing } = await supabase.from('coupons').select('*').eq('id', id).maybeSingle();
        if (!existing) return { success: false, message: 'Coupon not found' };

        const parsed = parseCouponInput(updates, existing);
        if (!parsed.ok) return { success: false, message: firstError(parsed.errors), errors: parsed.errors };

        if (parsed.value.code && parsed.value.code !== existing.code && (await this.codeTaken(parsed.value.code, id))) {
            return { success: false, message: 'A coupon with this code already exists' };
        }

        const { data, error } = await supabase
            .from('coupons')
            .update(parsed.value)
            .eq('id', id)
            .select()
            .single();

        if (error) return { success: false, message: error.message };
        await writeAuditLog({
            action: 'update',
            entityType: 'coupon',
            entityId: id,
            entityLabel: data.code,
            reason,
            before: sanitizeForAudit(existing),
            after: sanitizeForAudit(data),
            actor: audit.actor,
        });
        return { success: true, message: 'Coupon updated', data };
    }

    async deleteCoupon(id: string, audit: Audit) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const { data: existing } = await supabase.from('coupons').select('*').eq('id', id).maybeSingle();
        if (!existing) return { success: false, message: 'Coupon not found' };

        const { error } = await supabase.from('coupons').delete().eq('id', id);
        if (error) return { success: false, message: error.message };

        await writeAuditLog({
            action: 'delete',
            entityType: 'coupon',
            entityId: id,
            entityLabel: existing.code,
            reason,
            before: sanitizeForAudit(existing),
            actor: audit.actor,
        });
        return { success: true, message: 'Coupon deleted' };
    }
}
