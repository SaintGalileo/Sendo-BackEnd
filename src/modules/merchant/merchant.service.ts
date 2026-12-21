import { createHash } from 'crypto';
import axios from 'axios';
import { supabase } from '../../config/supabase';
import { normalizePreparationTime } from '../../common/utils/prepTime.util';
import { SocketService } from '../notifications/socket.service';
import { EmailService } from '../notifications/email.service';
import { MerchantEarningsService } from './earnings.service';
import { bankChangeService } from '../admin/bankChange.service';
import { kycService } from '../admin/kyc.service';
import { OrderStatus } from '../../common/constants/orderStatus';
import type { MerchantType } from '../admin/moduleMerchantTypes';
import { assertCanRequestWithdrawal } from '../../common/utils/withdrawalHold';
import { listWithdrawalSlotRows, pendingDebitAdjustmentTotal } from '../payments/withdrawalHolds';
import { resolveTimezone } from '../../common/utils/lagosTime';

const socketService = SocketService.getInstance();
const emailService = new EmailService();
const earningsService = new MerchantEarningsService();

/** Stable UUID-shaped id for synthetic "Uncategorized" catalog buckets (not stored in DB). */
function uncategorizedCategoryId(merchantId: string): string {
    const hex = createHash('sha1').update(`sendo:uncategorized:${merchantId}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export class MerchantOnboardingService {
    private merchantOrderSelect =
        '*, consumer:users!consumer_id(id, first_name, last_name, phone, email), address:addresses(*), items:order_items(*, product:products(*)), courier:couriers(*, user:users(*))';
    async registerMerchant(
        userId: string,
        firstName: string,
        lastName: string,
        shopName: string,
        type: MerchantType,
        description: string,
        contactPhone: string,
        contactEmail: string,
        address: string,
        city: string,
        state: string,
        postalCode: string,
        country: string,
        latitude: number,
        longitude: number,
        logoUrl: string,
        bannerUrl: string | undefined = undefined,
        openingTime: string = '',
        closingTime: string = '',
        activeDays: string[] = [],
        offDays: string[] | undefined = undefined,
        isPickupOnly: boolean = false,
        deliveryRadius: number = 0,
        preparationTime: string = '45-60',
        deliveryFee: number = 0,
        categories?: string[]
    ) {
        // Resolve categories: use explicit array or fall back to [type]
        const resolvedCategories = (categories && categories.length > 0) ? categories : [type];

        const { data, error } = await supabase
            .from('merchants')
            .insert([
                {
                    user_id: userId,
                    first_name: firstName,
                    last_name: lastName,
                    name: shopName,
                    type,
                    categories: resolvedCategories,
                    status: 'unverified',
                    description,
                    phone: contactPhone,
                    contact_email: contactEmail,
                    address,
                    city,
                    state,
                    postal_code: postalCode,
                    country,
                    latitude,
                    longitude,
                    logo_url: logoUrl,
                    banner_url: bannerUrl,
                    opening_time: openingTime,
                    closing_time: closingTime,
                    active_days: activeDays,
                    off_days: offDays,
                    is_pickup_only: isPickupOnly,
                    fulfillment_modes: isPickupOnly ? 'pickup' : 'both',
                    delivery_radius: deliveryRadius,
                    preparation_time: normalizePreparationTime(preparationTime),
                    delivery_fee: deliveryFee
                },
            ])
            .select()
            .single();

        if (error) {
            console.error('Error registering merchant:', error);
            return { success: false, message: 'Failed to register merchant' };
        }

        return { success: true, data };
    }

    async listMerchantsByUserId(userId: string) {
        const { data, error } = await supabase
            .from('merchants')
            .select('*')
            .eq('user_id', userId);

        if (error) {
            console.error('Error fetching merchants:', error);
            return { success: false, message: 'Merchants not found', data: [] };
        }

        return { success: true, data: data || [] };
    }

    async getMerchantByUserId(userId: string, merchantId?: string) {
        const { data, error } = await supabase
            .from('merchants')
            .select('*')
            .eq('user_id', userId);

        if (error) {
            console.error('Error fetching merchant(s):', error);
            return { success: false, message: 'Merchant not found', data: null, code: 'MERCHANT_NOT_FOUND' };
        }

        const normalizeMerchant = (m: any) => {
            if (!m) return m;
            const st = String(m.status || '').toLowerCase();
            // verification_status is the single source of truth for verification.
            const isVerified = String(m.verification_status || '').toLowerCase() === 'verified';
            return {
                ...m,
                verified: isVerified,
                verification_status: isVerified ? 'verified' : (m.verification_status || (st === 'pending_verification' ? 'pending' : 'unverified')),
            };
        };

        const merchants = (data || []).map(normalizeMerchant);
        if (merchants.length === 0) {
            return { success: false, message: 'Merchant not found', data: null, code: 'MERCHANT_NOT_FOUND' };
        }

        const mId = (merchantId && merchantId !== 'undefined' && merchantId !== 'null') ? String(merchantId).trim() : undefined;
        if (mId) {
            const match = merchants.find((m: any) => String(m.id) === mId);
            if (match) {
                return { success: true, data: match, merchants };
            }
        }

        // Backward compatibility & multi-merchant fallback:
        // If no specific merchantId requested (or requested merchantId was not found among user's stores),
        // default to the user's first store instead of failing.
        return { success: true, data: merchants[0], merchants };
    }

    async updateStore(merchantId: string, updateData: any) {
        const patch: Record<string, any> = { ...updateData };

        if (patch.serviceAreas !== undefined && patch.service_areas === undefined) {
            patch.service_areas = patch.serviceAreas;
        }
        delete patch.serviceAreas;

        if (Array.isArray(patch.service_areas)) {
            patch.service_areas = patch.service_areas
                .filter((sa: any) => sa && sa.state && sa.city)
                .map((sa: any) => ({
                    country: String(sa.country || 'Nigeria').trim(),
                    state: String(sa.state).trim(),
                    city: String(sa.city).trim(),
                    ...(sa.area && String(sa.area).trim() ? { area: String(sa.area).trim() } : {}),
                }));
        }

        // Handle categories array updates — sync the legacy `type` column.
        if (patch.categories !== undefined) {
            if (Array.isArray(patch.categories)) {
                if (patch.categories.length > 10) {
                    throw new Error('A store can have at most 10 categories.');
                }
                // Deduplicate and lowercase
                patch.categories = [...new Set(patch.categories.map((c: string) => String(c).trim().toLowerCase()))];
                // Keep legacy type column in sync with the first category.
                if (patch.categories.length > 0) {
                    patch.type = patch.categories[0];
                }
            }
        }

        if (patch.fulfillment_modes !== undefined) {
            const mode = String(patch.fulfillment_modes).toLowerCase();
            if (!['pickup', 'delivery', 'both'].includes(mode)) {
                throw new Error('fulfillment_modes must be pickup, delivery, or both');
            }
            patch.fulfillment_modes = mode;
            patch.is_pickup_only = mode === 'pickup';
        } else if (patch.is_pickup_only !== undefined) {
            patch.is_pickup_only = Boolean(patch.is_pickup_only);
            if (patch.fulfillment_modes === undefined) {
                patch.fulfillment_modes = patch.is_pickup_only ? 'pickup' : 'delivery';
            }
        }

        const { data, error } = await supabase
            .from('merchants')
            .update(patch)
            .eq('id', merchantId)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async updateStatus(merchantId: string, status: string | boolean) {
        const isGoingOnline = status === true || status === 'open' || status === 'online' || status === 'busy';

        if (isGoingOnline) {
            const { data: merchant } = await supabase
                .from('merchants')
                .select('verification_status')
                .eq('id', merchantId)
                .single();

            if (merchant && merchant.verification_status !== 'verified') {
                throw new Error('Your store must be verified by admin before going online.');
            }
        }

        let updateData: any = {};

        if (typeof status === 'boolean') {
            updateData = { is_online: status };
        } else {
            if (!['open', 'closed', 'busy', 'online', 'offline'].includes(status)) {
                throw new Error('Invalid status. Must be open, closed, busy, online, or offline.');
            }
            // If the user hasn't added a 'status' column yet, they should use 'is_online' boolean
            // But we'll try to update 'status' if a string is provided.
            updateData = { status };
        }

        const { data, error } = await supabase
            .from('merchants')
            .update(updateData)
            .eq('id', merchantId)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    // --- Products Integration (Enhancing Menu Service functionality) ---
    async getCategories(merchantId: string) {
        const { data, error } = await supabase
            .from('categories')
            .select('*')
            .eq('merchant_id', merchantId);

        if (error) throw new Error(error.message);
        return data;
    }

    async getCatalog(merchantId: string) {
        const [{ data: categories, error: catErr }, { data: allProducts, error: prodErr }] =
            await Promise.all([
                supabase
                    .from('categories')
                    .select(
                        '*, products(*, extra_groups:product_extra_groups(*, options:product_extra_options(*)))',
                    )
                    .eq('merchant_id', merchantId)
                    .order('created_at', { ascending: true }),
                supabase
                    .from('products')
                    .select(
                        '*, extra_groups:product_extra_groups(*, options:product_extra_options(*))',
                    )
                    .eq('merchant_id', merchantId)
                    .order('created_at', { ascending: false }),
            ]);

        if (catErr) throw new Error(catErr.message);
        if (prodErr) throw new Error(prodErr.message);

        const catalog = [...(categories || [])];
        const nestedIds = new Set<string>();
        for (const cat of catalog) {
            for (const p of (cat as { products?: { id?: string }[] }).products || []) {
                if (p?.id) nestedIds.add(String(p.id));
            }
        }

        // Admin (or bad data) can leave products without a category, or with a
        // category owned by another merchant — those never nest under catalog
        // categories and were invisible in the merchant app.
        const orphans = (allProducts || []).filter((p: { id?: string }) => !nestedIds.has(String(p.id)));
        if (orphans.length > 0) {
            catalog.push({
                id: uncategorizedCategoryId(merchantId),
                merchant_id: merchantId,
                name: 'Uncategorized',
                description: 'Assign these products to a category for the store menu',
                products: orphans,
            } as any);
        }

        return catalog;
    }

    async createCategory(merchantId: string, name: string, description?: string) {
        const { data, error } = await supabase
            .from('categories')
            .insert([{ merchant_id: merchantId, name, description }])
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async updateProductAvailability(merchantId: string, productId: string, isAvailable: boolean) {
        const { data, error } = await supabase
            .from('products')
            .update({ is_available: isAvailable }) // assuming 'is_available' column exists
            .eq('id', productId)
            .eq('merchant_id', merchantId)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async createProduct(merchantId: string, productData: any) {
        const basePrice = Number(productData.price) || 0;

        const { data, error } = await supabase
            .from('products')
            .insert([{
                ...productData,
                price: basePrice,
                merchant_id: merchantId,
            }])
            .select()
            .single();

        if (error) {
            console.error('Create product error:', error.message);
            throw new Error(error.message);
        }
        return data;
    }

    async updateProduct(merchantId: string, productId: string, updates: Record<string, any>) {
        const patch: Record<string, unknown> = { ...updates };

        if (updates.price !== undefined) {
            patch.price = Number(updates.price) || 0;
        }

        const { data, error } = await supabase
            .from('products')
            .update(patch)
            .eq('id', productId)
            .eq('merchant_id', merchantId)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async deleteProduct(merchantId: string, productId: string) {
        const { error } = await supabase
            .from('products')
            .delete()
            .eq('id', productId)
            .eq('merchant_id', merchantId);

        if (error) throw new Error(error.message);
        return true;
    }

    async updateCategory(merchantId: string, categoryId: string, updateData: any) {
        const { data, error } = await supabase
            .from('categories')
            .update(updateData)
            .eq('id', categoryId)
            .eq('merchant_id', merchantId)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async deleteCategory(merchantId: string, categoryId: string) {
        const { error } = await supabase
            .from('categories')
            .delete()
            .eq('id', categoryId)
            .eq('merchant_id', merchantId);

        if (error) throw new Error(error.message);
        return true;
    }

    // --- Order Management ---
    async getOrders(merchantId: string, pagination: any, status?: string) {
        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        let query = supabase
            .from('orders')
            .select(this.merchantOrderSelect, { count: 'exact' })
            .eq('merchant_id', merchantId);
        
        if (status) {
            query = query.eq('status', status);
        }

        const { data, count, error } = await query
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }

    async getOrderById(merchantId: string, orderId: string) {
        const { data, error } = await supabase
            .from('orders')
            .select(this.merchantOrderSelect)
            .eq('id', orderId)
            .eq('merchant_id', merchantId)
            .single();

        if (error) throw new Error(error.message);
        const order = data as any;
        return {
            ...order,
            order_type: order?.fulfillment_type || order?.order_type || 'delivery',
        };
    }

    async getOngoingOrders(merchantId: string, pagination: any) {
        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        const ongoingStatuses = [
            OrderStatus.PENDING,
            OrderStatus.ACCEPTED,
            OrderStatus.PREPARING,
            OrderStatus.READY_FOR_PICKUP,
            OrderStatus.PICKED_UP,
            OrderStatus.ON_THE_WAY
        ];

        const { data, count, error } = await supabase
            .from('orders')
            .select(this.merchantOrderSelect, { count: 'exact' })
            .eq('merchant_id', merchantId)
            .in('status', ongoingStatuses)
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }

    async getCompletedOrders(merchantId: string, pagination: any) {
        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        const { data, count, error } = await supabase
            .from('orders')
            .select(this.merchantOrderSelect, { count: 'exact' })
            .eq('merchant_id', merchantId)
            .eq('status', OrderStatus.DELIVERED)
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }

    async getCancelledOrders(merchantId: string, pagination: any) {
        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        const { data, count, error } = await supabase
            .from('orders')
            .select(this.merchantOrderSelect, { count: 'exact' })
            .eq('merchant_id', merchantId)
            .eq('status', OrderStatus.CANCELLED)
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }

    async getIncomingOrders(merchantId: string, pagination: any) {
        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        const { data, count, error } = await supabase
            .from('orders')
            .select(this.merchantOrderSelect, { count: 'exact' })
            .eq('merchant_id', merchantId)
            .eq('status', OrderStatus.PENDING)
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }

    async updateOrderStatus(merchantId: string, orderId: string, status: string) {
        const { data, error } = await supabase
            .from('orders')
            .update({ status })
            .eq('id', orderId)
            .eq('merchant_id', merchantId)
            .select()
            .single();

        if (error) throw new Error(error.message);

        // Notify User
        socketService.emitToUser(data.consumer_id, 'order_status_changed', data);

        return data;
    }

    // --- Product Extras (Add-ons) Management ---
    async createExtraGroup(merchantId: string, productId: string, groupData: any) {
        // Verify merchant owns the product
        const { data: product, error: pError } = await supabase
            .from('products')
            .select('id')
            .eq('id', productId)
            .eq('merchant_id', merchantId)
            .single();
        
        if (pError || !product) throw new Error('Product not found or access denied');

        const { data, error } = await supabase
            .from('product_extra_groups')
            .insert([{ ...groupData, product_id: productId }])
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async deleteExtraGroup(merchantId: string, groupId: string) {
        // Verify merchant owns the product associated with this group
        const { data: group, error: gError } = await supabase
            .from('product_extra_groups')
            .select('product_id, products(merchant_id)')
            .eq('id', groupId)
            .single();

        if (gError || !group) throw new Error('Extra group not found');
        
        // This check depends on how supabase returns joined data, 
        // usually it's group.products.merchant_id
        const groupMerchantId = Array.isArray(group.products)
            ? (group.products[0] as any)?.merchant_id
            : (group.products as any)?.merchant_id;
        if (groupMerchantId !== merchantId) throw new Error('Access denied');

        const { error } = await supabase
            .from('product_extra_groups')
            .delete()
            .eq('id', groupId);

        if (error) throw new Error(error.message);
        return true;
    }

    async addExtraOption(merchantId: string, groupId: string, optionData: any) {
        // Verify merchant owns the extra group
        const { data: group, error: gError } = await supabase
            .from('product_extra_groups')
            .select('id, products(merchant_id)')
            .eq('id', groupId)
            .single();

        if (gError || !group) throw new Error('Extra group not found');
        
        const groupMerchantId = Array.isArray(group.products)
            ? (group.products[0] as any)?.merchant_id
            : (group.products as any)?.merchant_id;
        if (groupMerchantId !== merchantId) throw new Error('Access denied');

        const { data, error } = await supabase
            .from('product_extra_options')
            .insert([{ ...optionData, extra_group_id: groupId }])
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async deleteExtraOption(merchantId: string, optionId: string) {
        // Verify merchant owns the extra group associated with this option
        const { data: option, error: oError } = await supabase
            .from('product_extra_options')
            .select('extra_group_id, product_extra_groups(products(merchant_id))')
            .eq('id', optionId)
            .single();

        if (oError || !option) throw new Error('Extra option not found');
        
        const joinedGroup = Array.isArray(option.product_extra_groups)
            ? option.product_extra_groups[0]
            : (option.product_extra_groups as any);
        const joinedProduct = Array.isArray(joinedGroup?.products)
            ? joinedGroup.products[0]
            : joinedGroup?.products;
        const optionMerchantId = joinedProduct?.merchant_id;
        if (optionMerchantId !== merchantId) throw new Error('Access denied');

        const { error } = await supabase
            .from('product_extra_options')
            .delete()
            .eq('id', optionId);

        if (error) throw new Error(error.message);
        return true;
    }

    // --- Payout Account Settings ---
    async savePayoutAccount(
        merchantId: string,
        details: { accountNumber: string; bankCode: string; bankName: string; accountName: string },
        requestedBy: string | null = null,
    ) {
        const { data: row, error: rowError } = await supabase.from('merchants').select('*').eq('id', merchantId).maybeSingle();
        if (rowError || !row) throw new Error(rowError?.message || 'Merchant store not found');

        const current = {
            bank_name: row.bank_name ?? row.payout_account?.bank_name ?? null,
            bank_code: row.bank_code ?? row.payout_account?.bank_code ?? null,
            account_number: row.account_number ?? row.payout_account?.account_number ?? null,
            account_name: row.account_name ?? row.payout_account?.account_name ?? null,
        };

        // The first account is set straight away. Changing an existing one goes through review and a
        // cooling-off period; until then payouts keep using the current account.
        const outcome = await bankChangeService.submitPayoutAccount({
            ownerType: 'merchant',
            ownerId: merchantId,
            ownerLabel: row.name || 'Merchant',
            requestedBy,
            current,
            next: details,
        });

        const { data: fresh } = await supabase.from('merchants').select('*').eq('id', merchantId).single();
        return { ...(fresh || row), pending_bank_change: outcome.pending, bank_change_id: outcome.requestId ?? null };
    }
    // --- Verification (KYC) ---
    async submitVerification(merchantId: string, userId: string, payload: any) {
        const verificationPayload = {
            merchant_id: merchantId,
            user_id: userId,
            id_type: payload.isCacRegistered ? 'CAC' : (payload.idType || 'NIN'),
            id_number: payload.isCacRegistered ? (payload.cacRcNumber || '') : (payload.idNumber || ''),
            is_cac_registered: !!payload.isCacRegistered,
            cac_rc_number: payload.cacRcNumber || null,
            business_legal_name: payload.businessLegalName || null,
            has_physical_store: !!payload.hasPhysicalStore,
            store_address: payload.storeAddress || null,
            store_city: payload.storeCity || null,
            store_state: payload.storeState || null,
            landmark: payload.landmark || null,
            storefront_photos: Array.isArray(payload.storefrontPhotos) ? payload.storefrontPhotos : (payload.storefrontPhotoUrl ? [payload.storefrontPhotoUrl] : []),
            storefront_photo_url: payload.storefrontPhotoUrl || (Array.isArray(payload.storefrontPhotos) ? payload.storefrontPhotos[0] : null),
            utility_bill_url: payload.utilityBillUrl || null,
            status: 'pending',
        };

        try {
            // A resubmission while the last one is still pending updates that case, so the officer, evidence and
            // inspection stay attached and the merchant appears once in the KYC queue.
            const { data: latest } = await supabase
                .from('merchant_verifications')
                .select('id, status')
                .eq('merchant_id', merchantId)
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle();
            if (latest && latest.status === 'pending') {
                await supabase
                    .from('merchant_verifications')
                    .update({ ...verificationPayload, updated_at: new Date().toISOString() })
                    .eq('id', latest.id);
            } else {
                await supabase.from('merchant_verifications').insert([verificationPayload]);
            }
        } catch (e: any) {
            console.warn('[submitVerification] Write to merchant_verifications warning:', e.message);
        }

        // Route the new submission to the regional officer for this state (best effort).
        await kycService.autoAssign(merchantId);

        // Never downgrade a store that is already verified: a resubmission is recorded for review only.
        const { data: updatedMerchant, error: mError } = await supabase
            .from('merchants')
            .update({
                verification_status: 'pending',
                status: 'pending_verification',
                verification_requested_at: new Date().toISOString(),
            })
            .eq('id', merchantId)
            .or('verification_status.is.null,verification_status.neq.verified')
            .select()
            .single();

        if (mError) {
            console.warn('[submitVerification] Merchant status update warning:', mError.message);
        }

        return updatedMerchant || { success: true };
    }

    async getVerificationStatus(merchantId: string) {
        const { data: store } = await supabase
            .from('merchants')
            .select('verified, verification_status, status')
            .eq('id', merchantId)
            .single();

        const { data: verification } = await supabase
            .from('merchant_verifications')
            .select('*')
            .eq('merchant_id', merchantId)
            .order('created_at', { ascending: false })
            .limit(1)
            .single();

        const isVerified = store?.verification_status === 'verified';
        return {
            verified: isVerified,
            status: store?.verification_status || (isVerified ? 'verified' : (store?.status === 'pending_verification' ? 'pending' : 'unverified')),
            verification: verification || null,
        };
    }

    private async assertWithdrawalAllowed(merchantId: string, timeZone: string | null | undefined, amount: number) {
        const earnings = await earningsService.getOrCreateEarnings(merchantId);
        const stored = Number(earnings.current_balance || 0);
        const [rows, pendingDebitAdjustments] = await Promise.all([
            listWithdrawalSlotRows('withdrawal_requests', 'merchant_id', merchantId),
            pendingDebitAdjustmentTotal('merchant', merchantId),
        ]);
        assertCanRequestWithdrawal({
            amount,
            storedBalance: stored,
            rows,
            pendingDebitAdjustments,
            timeZone: resolveTimezone(timeZone),
        });
    }

    // --- Payout Withdrawals ---
    async initiateWithdrawal(merchantId: string, userId: string, amount: number) {
        const { data: store, error: storeError } = await supabase
            .from('merchants')
            .select('*')
            .eq('id', merchantId)
            .single();

        if (storeError || !store) throw new Error('Merchant store not found');

        const accountNumber = store.account_number || store.payout_account?.account_number;
        const bankCode = store.bank_code || store.payout_account?.bank_code;
        const bankName = store.bank_name || store.payout_account?.bank_name;
        const accountName = store.account_name || store.payout_account?.account_name;

        if (!accountNumber || !bankName) {
            throw new Error('No payout bank account configured. Please add your payout account first.');
        }

        await this.assertWithdrawalAllowed(merchantId, store.timezone, amount);

        const { data: user } = await supabase.from('users').select('email, phone, first_name').eq('id', userId).single();
        const targetEmail = user?.email || store.contact_email;
        const targetPhone = user?.phone || store.phone || store.contact_phone;
        const otpKey = targetPhone || `withdrawal:${userId}`;

        const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

        const { error: otpInsertErr } = await supabase.from('otps').insert([{
            phone: otpKey,
            otp_code: otpCode,
            expires_at: expiresAt,
            is_verified: false,
        }]);
        if (otpInsertErr) {
            console.error('[initiateWithdrawal] OTP insert error:', otpInsertErr.message);
            throw new Error('Failed to generate verification OTP. Please try again.');
        }

        // 1. Send SMS via Termii (use dnd channel & Sendo sender ID like authService)
        if (targetPhone) {
            try {
                const termiiApiKey = process.env.TERMII_API_KEY;
                if (termiiApiKey) {
                    const cleanPhone = targetPhone.startsWith('+')
                        ? targetPhone.substring(1)
                        : (targetPhone.startsWith('0') ? '234' + targetPhone.substring(1) : targetPhone);

                    const smsRes = await axios.post('https://api.ng.termii.com/api/sms/send', {
                        to: cleanPhone,
                        from: process.env.TERMII_SENDER_ID || 'Sendo',
                        sms: `Your Sendo payout withdrawal verification code is ${otpCode}. Valid for 10 minutes.`,
                        type: 'plain',
                        channel: 'dnd',
                        api_key: termiiApiKey,
                    });
                    console.log(`[WITHDRAWAL SMS] OTP sent via Termii SMS to ${cleanPhone}:`, smsRes.data);
                } else {
                    console.warn(`[WITHDRAWAL SMS] TERMII_API_KEY missing. SMS logged: ${otpCode} for ${targetPhone}`);
                }
            } catch (smsErr: any) {
                console.error('[WITHDRAWAL SMS] Termii error:', smsErr.response?.data || smsErr.message);
            }
        }

        // 2. Send Email Notification
        if (targetEmail) {
            await emailService.sendEmail(
                targetEmail,
                'Sendo Payout Withdrawal Code',
                `<p>Hello ${user?.first_name || store.name},</p><p>Your 6-digit verification code to confirm payout withdrawal of <b>₦${amount.toLocaleString()}</b> is:</p><h1 style="color: #fb272c;">${otpCode}</h1><p>Valid for 10 minutes. Do not share this code.</p>`
            );
        }

        console.log(`[WITHDRAWAL OTP] Code generated for user ${userId} / merchant ${merchantId}: ${otpCode}`);

        return {
            success: true,
            message: `Verification code sent via SMS to ${targetPhone || 'your phone number'} and email.`,
            otpCode,
            amount,
            payoutAccount: {
                accountNumber,
                bankName,
                accountName,
            }
        };
    }

    async confirmWithdrawal(merchantId: string, userId: string, amount: number, otpCode: string) {
        const { data: store } = await supabase
            .from('merchants')
            .select('*')
            .eq('id', merchantId)
            .single();

        const { data: user } = await supabase
            .from('users')
            .select('phone')
            .eq('id', userId)
            .maybeSingle();

        const otpKeys = Array.from(
            new Set(
                [user?.phone, store?.phone, store?.contact_phone, `withdrawal:${userId}`].filter(Boolean) as string[]
            )
        );

        const { data: otpRecords } = await supabase
            .from('otps')
            .select('*')
            .in('phone', otpKeys)
            .eq('otp_code', otpCode.trim())
            .eq('is_verified', false)
            .gt('expires_at', new Date().toISOString())
            .order('created_at', { ascending: false })
            .limit(1);

        const latestOtp = otpRecords && otpRecords[0];
        if (!latestOtp) {
            throw new Error('Invalid or expired verification OTP code. Please check and try again.');
        }

        await this.assertWithdrawalAllowed(merchantId, store?.timezone, amount);

        const accountNumber = store?.account_number || store?.payout_account?.account_number || '';
        const bankCode = store?.bank_code || store?.payout_account?.bank_code || '';
        const bankName = store?.bank_name || store?.payout_account?.bank_name || 'Bank';
        const accountName = store?.account_name || store?.payout_account?.account_name || store?.name || 'Merchant';

        const { data: withdrawal, error } = await supabase
            .from('withdrawal_requests')
            .insert([{
                merchant_id: merchantId,
                user_id: userId,
                amount,
                bank_name: bankName,
                account_number: accountNumber,
                account_name: accountName,
                bank_code: bankCode,
                status: 'pending',
                otp_code: otpCode,
            }])
            .select()
            .single();

        if (error) {
            console.error('[confirmWithdrawal] Error inserting withdrawal:', error.message);
            if (error.code === '23505') {
                throw new Error('You already have a withdrawal waiting for approval. Wait until it is paid or rejected before requesting another.');
            }
            throw new Error(error.message);
        }

        try {
            await supabase.from('otps').update({ is_verified: true }).eq('id', latestOtp.id);
        } catch (e) {}

        return withdrawal;
    }

    async getWithdrawals(merchantId: string) {
        const { data, error } = await supabase
            .from('withdrawal_requests')
            .select('*')
            .eq('merchant_id', merchantId)
            .order('created_at', { ascending: false });

        if (error) {
            console.warn('[getWithdrawals] Error fetching withdrawals:', error.message);
            return [];
        }
        return data || [];
    }
}
