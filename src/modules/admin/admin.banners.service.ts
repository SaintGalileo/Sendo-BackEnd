import { supabase } from '../../config/supabase';
import { firstError, parseBannerInput } from '../../common/utils/promotionInput';
import { type AuditActor, requireAuditReason, sanitizeForAudit, writeAuditLog } from './admin.audit';

type Audit = { actor: AuditActor; reason: string };

export class AdminBannersService {
    async list(page = 1, limit = 20) {
        const offset = (page - 1) * limit;
        const { data, error, count } = await supabase
            .from('banners')
            .select('*', { count: 'exact' })
            .order('priority', { ascending: true })
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) return { success: false, message: error.message, data: null };
        return {
            success: true,
            data,
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        };
    }

    async get(id: string) {
        const { data, error } = await supabase.from('banners').select('*').eq('id', id).maybeSingle();
        if (error) return { success: false, message: error.message, data: null };
        if (!data) return { success: false, message: 'Banner not found', data: null };
        return { success: true, data };
    }

    async create(body: Record<string, any>, audit: Audit) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const parsed = parseBannerInput(body, true);
        if (!parsed.ok) return { success: false, message: firstError(parsed.errors), errors: parsed.errors };

        const { data, error } = await supabase.from('banners').insert([parsed.value]).select().single();
        if (error) return { success: false, message: error.message };

        await writeAuditLog({
            action: 'create',
            entityType: 'banner',
            entityId: data.id,
            entityLabel: data.title,
            reason,
            after: sanitizeForAudit(data),
            actor: audit.actor,
        });
        return { success: true, message: 'Banner created', data };
    }

    async update(id: string, updates: Record<string, any>, audit: Audit) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const { data: existing } = await supabase.from('banners').select('*').eq('id', id).maybeSingle();
        if (!existing) return { success: false, message: 'Banner not found' };

        const parsed = parseBannerInput(updates, false);
        if (!parsed.ok) return { success: false, message: firstError(parsed.errors), errors: parsed.errors };

        const { data, error } = await supabase
            .from('banners')
            .update({ ...parsed.value, updated_at: new Date().toISOString() })
            .eq('id', id)
            .select()
            .single();
        if (error) return { success: false, message: error.message };

        await writeAuditLog({
            action: 'update',
            entityType: 'banner',
            entityId: id,
            entityLabel: data.title,
            reason,
            before: sanitizeForAudit(existing),
            after: sanitizeForAudit(data),
            actor: audit.actor,
        });
        return { success: true, message: 'Banner updated', data };
    }

    async delete(id: string, audit: Audit) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };

        const { data: existing } = await supabase.from('banners').select('*').eq('id', id).maybeSingle();
        if (!existing) return { success: false, message: 'Banner not found' };

        const { error } = await supabase.from('banners').delete().eq('id', id);
        if (error) return { success: false, message: error.message };

        await writeAuditLog({
            action: 'delete',
            entityType: 'banner',
            entityId: id,
            entityLabel: existing.title,
            reason,
            before: sanitizeForAudit(existing),
            actor: audit.actor,
        });
        return { success: true, message: 'Banner deleted' };
    }
}
