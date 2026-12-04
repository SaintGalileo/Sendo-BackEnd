import { supabase } from '../../config/supabase';

export class AdminReviewsService {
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
}
