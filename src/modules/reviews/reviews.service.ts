import { supabase } from '../../config/supabase';

export class ReviewsService {
    private async updateEntityAverageRating(entity: 'merchant' | 'courier', entityId: string) {
        const column = entity === 'merchant' ? 'merchant_id' : 'courier_id';
        const table = entity === 'merchant' ? 'merchants' : 'couriers';

        const { data, error } = await supabase
            .from('reviews')
            .select('rating')
            .eq(column, entityId);

        if (error) throw new Error(error.message);
        const rows = data || [];
        if (rows.length === 0) return;

        const avg = rows.reduce((sum: number, row: any) => sum + Number(row.rating || 0), 0) / rows.length;
        await supabase.from(table).update({ rating: Number(avg.toFixed(2)) }).eq('id', entityId);
    }

    async createReview(
        userId: string,
        targetId: string,
        type: 'store' | 'courier',
        rating: number,
        comment = '',
        orderId?: string,
    ) {
        const numericRating = Number(rating);
        if (isNaN(numericRating) || numericRating < 1 || numericRating > 5) {
            throw new Error('Rating must be between 1 and 5');
        }
        if (type !== 'store' && type !== 'courier') {
            throw new Error('Type must be either store or courier');
        }

        const targetCol = type === 'store' ? 'merchant_id' : 'courier_id';
        const payload: any = {
            user_id: userId,
            rating: Math.round(numericRating),
            comment: comment || '',
            [targetCol]: targetId,
        };
        if (orderId) {
            payload.order_id = orderId;
        }

        let saved: any = null;
        if (orderId) {
            const { data: existing } = await supabase
                .from('reviews')
                .select('id')
                .eq('user_id', userId)
                .eq('order_id', orderId)
                .eq(targetCol, targetId)
                .maybeSingle();

            if (existing?.id) {
                const { data, error } = await supabase
                    .from('reviews')
                    .update({ rating: payload.rating, comment: payload.comment })
                    .eq('id', existing.id)
                    .select()
                    .single();
                if (error) throw new Error(error.message);
                saved = data;
            }
        }

        if (!saved) {
            const { data, error } = await supabase
                .from('reviews')
                .insert([payload])
                .select()
                .single();
            if (error) throw new Error(error.message);
            saved = data;
        }

        if (type === 'store') {
            await this.updateEntityAverageRating('merchant', targetId);
        } else {
            await this.updateEntityAverageRating('courier', targetId);
        }

        return saved;
    }

    async getOrderReviews(userId: string, orderId: string) {
        const { data, error } = await supabase
            .from('reviews')
            .select('*')
            .eq('user_id', userId)
            .eq('order_id', orderId);

        if (error) throw new Error(error.message);
        const rows = data || [];
        return {
            storeReview: rows.find((r: any) => !!r.merchant_id) || null,
            courierReview: rows.find((r: any) => !!r.courier_id) || null,
        };
    }

    async getStoreReviews(storeId: string, pagination: any) {
        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        const { data, count, error } = await supabase
            .from('reviews')
            .select('*, user:users(full_name, avatar_url)', { count: 'exact' })
            .eq('merchant_id', storeId)
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }

    async getCourierReviews(courierId: string, pagination: any) {
        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        const { data, count, error } = await supabase
            .from('reviews')
            .select('*, user:users(full_name, avatar_url)', { count: 'exact' })
            .eq('courier_id', courierId)
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }
}
