import { supabase } from '../../config/supabase';
import {
    type AuditActor,
    requireAuditReason,
    sanitizeForAudit,
    writeAuditLog,
} from './admin.audit';

export class AdminReviewsService {
    private async updateEntityAverageRating(entity: 'merchant' | 'courier', entityId: string) {
        const column = entity === 'merchant' ? 'merchant_id' : 'courier_id';
        const table = entity === 'merchant' ? 'merchants' : 'couriers';

        const { data, error } = await supabase.from('reviews').select('rating').eq(column, entityId);

        if (error) return { success: false, message: error.message };
        const rows = data || [];
        if (rows.length === 0) return { success: true };

        const avg = rows.reduce((sum: number, row: any) => sum + Number(row.rating || 0), 0) / rows.length;
        await supabase.from(table).update({ rating: Number(avg.toFixed(2)) }).eq('id', entityId);
        return { success: true };
    }
    /** Overview of customer ratings (1-5 stars) for couriers or stores, newest first. */
    async list(filters: { type: 'courier' | 'store'; page?: number; limit?: number }) {
        const page = Math.max(filters.page || 1, 1);
        const limit = Math.min(Math.max(filters.limit || 20, 1), 100);
        const offset = (page - 1) * limit;

        let query = supabase
            .from('reviews')
            .select(
                `id, rating, comment, created_at, order_id, merchant_id, courier_id,
                 user:users!reviews_user_id_fkey(first_name, last_name),
                 merchant:merchants!reviews_merchant_id_fkey(name),
                 courier:couriers!reviews_courier_id_fkey(id, user:users!couriers_user_id_fkey(first_name, last_name))`,
                { count: 'exact' },
            )
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        query = filters.type === 'courier' ? query.not('courier_id', 'is', null) : query.not('merchant_id', 'is', null);

        const { data, error, count } = await query;
        if (error) return { success: false, message: error.message, data: null };

        return {
            success: true,
            data,
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        };
    }

    async deleteReview(id: string, audit: { actor: AuditActor; reason: string }) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) {
            return { success: false, message: 'A note is required (min 3 characters)', data: null };
        }

        const { data: existing, error: getErr } = await supabase
            .from('reviews')
            .select('*')
            .eq('id', id)
            .maybeSingle();
        if (getErr || !existing) {
            return { success: false, message: getErr?.message || 'Review not found', data: null };
        }

        const { error } = await supabase.from('reviews').delete().eq('id', id);
        if (error) return { success: false, message: error.message, data: null };

        if (existing.merchant_id) {
            await this.updateEntityAverageRating('merchant', existing.merchant_id as string);
        }
        if (existing.courier_id) {
            await this.updateEntityAverageRating('courier', existing.courier_id as string);
        }

        await writeAuditLog({
            action: 'delete',
            entityType: 'review',
            entityId: id,
            entityLabel: `order ${existing.order_id || '—'}`,
            reason,
            before: sanitizeForAudit(existing),
            actor: audit.actor,
        });

        return { success: true, message: 'Review removed', data: null };
    }
}
