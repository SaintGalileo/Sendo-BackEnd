import { supabase } from '../../config/supabase';
import { HIDDEN_MERCHANT_STATUSES, isMerchantPubliclyVisible } from '../../common/utils/merchantVisibility';

export class ProductsService {
    async getProductById(productId: string) {
        const { data, error } = await supabase
            .from('products')
            .select(`
                *,
                category:categories(*),
                merchant:merchants(*),
                extra_groups:product_extra_groups(
                    *,
                    options:product_extra_options(*)
                )
            `)
            .eq('id', productId)
            .single();

        if (error) throw new Error(error.message);
        // Products from unverified or hidden merchants are not visible to consumers.
        if (!isMerchantPubliclyVisible(data?.merchant)) {
            const notFound: any = new Error('Product not found');
            notFound.statusCode = 404;
            throw notFound;
        }
        return data;
    }

    async getProducts(filters: any, pagination: any) {
        // Inner join on merchants so unverified or hidden stores never leak products.
        let query = supabase
            .from('products')
            .select(
                '*, merchant:merchants!inner(*), category:categories(*), extra_groups:product_extra_groups(*, options:product_extra_options(*))',
                { count: 'exact' },
            )
            .or('verification_status.eq.verified,verified.eq.true', { foreignTable: 'merchant' })
            .not('merchant.status', 'in', `(${HIDDEN_MERCHANT_STATUSES.map((s) => `"${s}"`).join(',')})`);

        if (filters.storeId) {
            query = query.eq('merchant_id', filters.storeId);
        }

        if (filters.search) {
            query = query.ilike('name', `%${filters.search}%`);
        }

        const from = pagination.offset;
        const to = from + pagination.limit - 1;
        query = query.range(from, to);

        const { data, count, error } = await query;
        if (error) throw new Error(error.message);

        return { data: data || [], totalCount: count || 0 };
    }
}
