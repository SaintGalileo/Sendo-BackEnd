import { supabase } from '../../config/supabase';

/** Merchant statuses that must never appear on consumer-facing surfaces. */
export const HIDDEN_MERCHANT_STATUSES = ['suspended', 'banned', 'deleted', 'rejected'] as const;

/** A merchant is public only after admin verification and while not in a hidden status. */
export function isMerchantPubliclyVisible(merchant: any): boolean {
    if (!merchant) return false;
    // verification_status is the single source of truth; merchants_verified_matches_status keeps `verified` in step.
    const verified = merchant.verification_status === 'verified';
    const status = String(merchant.status || '').toLowerCase();
    return verified && !(HIDDEN_MERCHANT_STATUSES as readonly string[]).includes(status);
}

/** Throws when the store is unverified, hidden, or missing. Use before reading a store's catalog. */
export async function assertStorePublic(storeId: string): Promise<void> {
    const { data, error } = await supabase
        .from('merchants')
        .select('id, status, verification_status')
        .eq('id', storeId)
        .maybeSingle();

    if (error) throw new Error(error.message);
    if (!isMerchantPubliclyVisible(data)) {
        const notFound: any = new Error('Store is not verified or currently unavailable.');
        notFound.statusCode = 404;
        throw notFound;
    }
}
