import { supabase } from '../../config/supabase';

export class CouponsService {
    async getAvailableCoupons(userId?: string) {
        const now = new Date().toISOString();
        const { data, error } = await supabase
            .from('coupons')
            .select('*')
            .eq('is_active', true);

        if (error) throw new Error(error.message);
        return (data || []).filter((row) => {
            const until = row.expires_at || row.valid_until;
            if (until && until < now) return false;
            if (row.max_uses && Number(row.used_count || 0) >= Number(row.max_uses)) return false;
            // Customer-wise coupons are only shown to the customer they were issued to.
            if (row.customer_id && row.customer_id !== userId) return false;
            return true;
        });
    }

    async applyCoupon(userId: string, code: string) {
        const now = new Date().toISOString();
        const { data: coupon, error } = await supabase
            .from('coupons')
            .select('*')
            .eq('code', code.toUpperCase())
            .eq('is_active', true)
            .single();

        const until = coupon?.expires_at || coupon?.valid_until;
        if (error || !coupon || (until && until < now)) throw new Error('Invalid or expired coupon');

        if (coupon.customer_id && coupon.customer_id !== userId) {
            throw new Error('Invalid or expired coupon');
        }
        if (coupon.max_uses && Number(coupon.used_count || 0) >= Number(coupon.max_uses)) {
            throw new Error('This coupon has reached its usage limit');
        }

        // Check user usage limit
        const { count, error: usageError } = await supabase
            .from('coupon_usages')
            .select('*', { count: 'exact', head: true })
            .eq('user_id', userId)
            .eq('coupon_id', coupon.id);

        if (usageError) throw new Error(usageError.message);

        if (coupon.usage_limit_per_user && (count || 0) >= coupon.usage_limit_per_user) {
            throw new Error('You have reached the usage limit for this coupon');
        }

        // Return discount value logic to caller (e.g. cart or checkout)
        return coupon;
    }
}
