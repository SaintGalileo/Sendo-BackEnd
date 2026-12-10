import axios from 'axios';
import { supabase } from '../../config/supabase';
import { EmailService } from '../notifications/email.service';
import { moduleToMerchantTypes, COMMERCIAL_MERCHANT_TYPES } from './moduleMerchantTypes';
import { inspectionBlocksVerification } from '../../common/utils/kyc';
import { normalizeScope } from './admin.scope';
import {
    defaultServiceAreas,
    geocodeAddress,
    isValidTimezone,
    normalizeCategories,
    normalizeServiceAreas,
    normalizeStateName,
    parseFulfillmentMode,
} from '../../common/utils/merchantLocation';
import {
    type AuditActor,
    requireAuditReason,
    sanitizeForAudit,
    writeAuditLog,
} from './admin.audit';
import { MerchantOnboardingService } from '../merchant/merchant.service';
import { WalletService } from '../payments/wallet.service';
import { SeerBitService } from '../payments/seerbit.service';
import { maskAccountNumber } from '../../common/utils/bankChange';
import { isTestMerchant } from './admin.testAccounts';

const merchantOnboarding = new MerchantOnboardingService();
const walletService = new WalletService();
const seerbitService = new SeerBitService();

interface ListFilters {
    search?: string;
    type?: string;
    status?: string;
    module?: string;
    city?: string;
    state?: string;
    zone?: string;
    page?: number;
    limit?: number;
}

const ALLOWED_MERCHANT_TYPES = COMMERCIAL_MERCHANT_TYPES;

interface CreateStoreInput {
    name: string;
    type: string;
    owner_name?: string;
    first_name?: string;
    last_name?: string;
    status?: string;
    phone?: string;
    email?: string;
    address?: string;
    city?: string;
    state?: string;
    postal_code?: string;
    country?: string;
    latitude?: number | null;
    longitude?: number | null;
    logo_url?: string | null;
    banner_url?: string | null;
    description?: string;
    verification_rejection_reason?: string | null;
    opening_time?: string | null;
    closing_time?: string | null;
    // Operational hours & delivery configuration
    active_days?: string[] | null;
    off_days?: string[] | null;
    is_pickup_only?: boolean | null;
    delivery_radius?: number | null;
    preparation_time?: string | null;
    delivery_fee?: number | null;
    // Location and fulfilment, same shape as the vendor app
    area?: string | null;
    service_areas?: unknown;
    categories?: unknown;
    fulfillment_modes?: string | null;
    secondary_phone?: string | null;
    timezone?: string | null;
}

function isVerificationComplete(row: Record<string, any>): { ok: boolean; missing: string[] } {
    const missing: string[] = [];
    if (!String(row.name || '').trim()) missing.push('name');
    if (!String(row.type || '').trim()) missing.push('type');
    if (!String(row.phone || '').trim()) missing.push('phone');
    if (!String(row.contact_email || '').trim()) missing.push('email');
    if (!String(row.address || '').trim()) missing.push('address');
    if (row.latitude == null || !Number.isFinite(Number(row.latitude))) missing.push('latitude');
    if (row.longitude == null || !Number.isFinite(Number(row.longitude))) missing.push('longitude');
    if (!String(row.logo_url || '').trim()) missing.push('logo');
    if (!String(row.banner_url || '').trim()) missing.push('banner');
    if (!String(row.opening_time || '').trim()) missing.push('opening_time');
    if (!String(row.closing_time || '').trim()) missing.push('closing_time');
    return { ok: missing.length === 0, missing };
}

export class AdminStoresService {
    async createStore(input: CreateStoreInput, audit?: { actor: AuditActor; reason: string }) {
        const reason = audit ? requireAuditReason(audit.reason) : 'Merchant created via admin';
        if (audit && !requireAuditReason(audit.reason)) {
            return { success: false, message: 'A note is required (min 3 characters)', data: null };
        }
        const name = (input.name || '').trim();
        const type = (input.type || '').trim().toLowerCase();
        if (!name) return { success: false, message: 'Merchant name is required', data: null };
        if (!ALLOWED_MERCHANT_TYPES.includes(type as (typeof ALLOWED_MERCHANT_TYPES)[number])) {
            return {
                success: false,
                message: `type must be one of: ${ALLOWED_MERCHANT_TYPES.join(', ')}`,
                data: null,
            };
        }

        let firstName = (input.first_name || '').trim();
        let lastName = (input.last_name || '').trim();
        if (!firstName && !lastName && input.owner_name) {
            const parts = input.owner_name.trim().split(/\s+/);
            firstName = parts[0] || '';
            lastName = parts.slice(1).join(' ') || '';
        }
        if (!firstName) return { success: false, message: 'Owner first name is required', data: null };

        const phone = (input.phone || '').trim() || null;
        const email = (input.email || '').trim().toLowerCase() || null;
        if (!phone && !email) {
            return { success: false, message: 'Phone or email is required for the merchant owner', data: null };
        }

        const status = (input.status || 'verified').trim().toLowerCase();

        const openingTime = (input.opening_time || '').trim();
        const closingTime = (input.closing_time || '').trim();
        if (!openingTime || !closingTime) {
            return {
                success: false,
                message: 'opening_time and closing_time are required',
                data: null,
            };
        }

        let userId: string | null = null;
        if (phone) {
            const { data: byPhone } = await supabase.from('users').select('id, role').eq('phone', phone).maybeSingle();
            if (byPhone) userId = byPhone.id as string;
        }
        if (!userId && email) {
            const { data: byEmail } = await supabase.from('users').select('id, role').eq('email', email).maybeSingle();
            if (byEmail) userId = byEmail.id as string;
        }

        if (userId) {
            await supabase
                .from('users')
                .update({
                    first_name: firstName,
                    last_name: lastName || null,
                    email: email ?? undefined,
                    role: 'merchant',
                })
                .eq('id', userId);
        } else {
            const { data: newUser, error: userError } = await supabase
                .from('users')
                .insert([
                    {
                        phone,
                        email,
                        first_name: firstName,
                        last_name: lastName || null,
                        role: 'merchant',
                    },
                ])
                .select('id')
                .single();
            if (userError || !newUser) {
                return { success: false, message: userError?.message || 'Failed to create merchant owner', data: null };
            }
            userId = newUser.id as string;
        }

        const state = normalizeStateName(input.state);
        const city = (input.city || '').trim() || null;
        const area = (input.area || '').trim() || null;

        let lat = input.latitude != null ? Number(input.latitude) : null;
        let lng = input.longitude != null ? Number(input.longitude) : null;
        const warnings: string[] = [];
        if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
            // No map pin: look the address up so dispatch still has coordinates.
            const found = await geocodeAddress({ address: input.address, area, city, state });
            if (found) {
                lat = found.latitude;
                lng = found.longitude;
            } else {
                lat = null;
                lng = null;
                warnings.push('The address could not be placed on the map. Pin the merchant before verifying it.');
            }
        }

        const fulfillment =
            parseFulfillmentMode(input.fulfillment_modes) ?? (input.is_pickup_only ? 'pickup' : 'delivery');
        const timezone = isValidTimezone(input.timezone) ? String(input.timezone).trim() : 'Africa/Lagos';
        const serviceAreas = normalizeServiceAreas(input.service_areas);

        const { data, error } = await supabase
            .from('merchants')
            .insert([
                {
                    user_id: userId,
                    first_name: firstName,
                    last_name: lastName || null,
                    name,
                    type,
                    status,
                    phone,
                    contact_email: email,
                    secondary_phone: (input.secondary_phone || '').trim() || null,
                    address: input.address || null,
                    city,
                    state,
                    area,
                    postal_code: input.postal_code || null,
                    country: input.country || null,
                    service_areas: serviceAreas.length
                        ? serviceAreas
                        : defaultServiceAreas({ state, city, area, country: input.country }),
                    categories: normalizeCategories(input.categories, type),
                    fulfillment_modes: fulfillment,
                    timezone,
                    latitude: lat,
                    longitude: lng,
                    logo_url: input.logo_url || null,
                    banner_url: input.banner_url || null,
                    description: input.description || null,
                    opening_time: openingTime,
                    closing_time: closingTime,
                    active_days: input.active_days ?? undefined,
                    off_days: input.off_days ?? undefined,
                    is_pickup_only: fulfillment === 'pickup',
                    delivery_radius: input.delivery_radius ?? undefined,
                    preparation_time: input.preparation_time ?? undefined,
                    delivery_fee: input.delivery_fee ?? undefined,
                    // Keep the verification flags in step with the requested status.
                    verification_status: status === 'verified' ? 'verified' : 'unverified',
                    verified: status === 'verified',
                    verified_at: status === 'verified' ? new Date().toISOString() : null,
                },
            ])
            .select(`
                *,
                user:users!merchants_user_id_fkey(id, first_name, last_name, phone, email)
            `)
            .single();

        if (error) return { success: false, message: error.message, data: null };
        if (audit?.actor) {
            await writeAuditLog({
                action: 'create',
                entityType: 'merchant',
                entityId: data.id,
                entityLabel: data.name,
                reason: reason!,
                after: sanitizeForAudit(data),
                actor: audit.actor,
            });
        }
        return { success: true, message: 'Merchant created', data, warnings };
    }

    async listStores(filters: ListFilters) {
        const page = filters.page || 1;
        const limit = filters.limit || 20;
        const offset = (page - 1) * limit;

        let query = supabase
            .from('merchants')
            .select(`
                *,
                user:users!merchants_user_id_fkey(id, first_name, last_name, phone, email, avatar_url)
            `, { count: 'exact' })
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (filters.type) {
            query = query.eq('type', filters.type);
        } else {
            const types = moduleToMerchantTypes(filters.module);
            if (types) {
                query = query.in('type', types);
            }
        }

        const { city, state } = normalizeScope({
            module: filters.module,
            city: filters.city,
            state: filters.state,
            zone: filters.zone,
        });
        if (city) query = query.eq('city', city);
        if (state) query = query.eq('state', state);

        if (filters.status) {
            query = query.eq('status', filters.status);
        }
        if (filters.search) {
            query = query.ilike('name', `%${filters.search}%`);
        }

        const { data, error, count } = await query;
        if (error) return { success: false, message: error.message, data: null };

        const rows = (data || []).map((row: any) => ({
            ...row,
            is_test:
                row.is_test === true ||
                String(row.description || '').includes('[TEST ACCOUNT]') ||
                isTestMerchant(row.id, row.name),
        }));

        return {
            success: true,
            data: rows,
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        };
    }

    /** Read-only finance view for one store: earnings balance, wallet activity, withdrawals, and discount. */
    async getStoreFinance(id: string) {
        const { data: store, error: storeErr } = await supabase
            .from('merchants')
            .select(
                'id, user_id, discount, bank_name, bank_code, account_number, account_name, payout_account',
            )
            .eq('id', id)
            .maybeSingle();
        if (storeErr) return { success: false, message: storeErr.message, data: null };
        if (!store) return { success: false, message: 'Store not found', data: null };

        const [earningsRes, withdrawalsRes, walletRes, pendingChangeRes] = await Promise.all([
            supabase
                .from('merchant_earnings')
                .select('total_earnings, current_balance, updated_at')
                .eq('merchant_id', id)
                .maybeSingle(),
            supabase
                .from('withdrawal_requests')
                .select('id, amount, status, bank_name, account_number, account_name, rejection_reason, created_at, updated_at')
                .eq('merchant_id', id)
                .order('created_at', { ascending: false })
                .limit(50),
            store.user_id
                ? supabase
                      .from('wallets')
                      .select('id, balance, virtual_account_number, virtual_account_bank, virtual_account_name, virtual_account_reference')
                      .eq('user_id', store.user_id)
                      .maybeSingle()
                : Promise.resolve({ data: null, error: null }),
            supabase
                .from('bank_account_change_requests')
                .select('id, status, new_bank_name, new_bank_code, new_account_number, new_account_name, created_at')
                .eq('owner_type', 'merchant')
                .eq('owner_id', id)
                .eq('status', 'pending')
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle(),
        ]);

        if (earningsRes.error) return { success: false, message: earningsRes.error.message, data: null };
        if (withdrawalsRes.error) return { success: false, message: withdrawalsRes.error.message, data: null };
        if (walletRes.error) return { success: false, message: walletRes.error.message, data: null };

        let transactions: unknown[] = [];
        if (walletRes.data?.id) {
            const { data: txRows, error: txErr } = await supabase
                .from('wallet_transactions')
                .select('id, amount, type, description, order_id, created_at')
                .eq('wallet_id', walletRes.data.id)
                .order('created_at', { ascending: false })
                .limit(50);
            if (txErr) return { success: false, message: txErr.message, data: null };
            transactions = txRows || [];
        }

        const payout = store as Record<string, unknown>;
        const nested = (payout.payout_account || {}) as Record<string, unknown>;
        const currentBank = {
            bank_name: (payout.bank_name ?? nested.bank_name ?? null) as string | null,
            bank_code: (payout.bank_code ?? nested.bank_code ?? null) as string | null,
            account_number: (payout.account_number ?? nested.account_number ?? null) as string | null,
            account_name: (payout.account_name ?? nested.account_name ?? null) as string | null,
        };

        const w = walletRes.data as Record<string, unknown> | null;
        const virtualAccount = w
            ? {
                  bank_name: (w.virtual_account_bank as string) || null,
                  account_number: (w.virtual_account_number as string) || null,
                  account_name: (w.virtual_account_name as string) || null,
                  reference: (w.virtual_account_reference as string) || null,
              }
            : null;

        const pendingRow = pendingChangeRes.data as Record<string, unknown> | null;

        return {
            success: true,
            message: 'Store finance loaded',
            data: {
                discount: Number(store.discount || 0),
                earnings: earningsRes.data,
                wallet: walletRes.data ? { balance: Number(walletRes.data.balance || 0) } : null,
                virtual_account: virtualAccount,
                payout_bank: {
                    ...currentBank,
                    account_number_masked: maskAccountNumber(currentBank.account_number),
                },
                pending_bank_change: pendingRow
                    ? {
                          id: pendingRow.id,
                          status: pendingRow.status,
                          bank_name: pendingRow.new_bank_name,
                          account_number_masked: maskAccountNumber(
                              pendingRow.new_account_number as string | null | undefined,
                          ),
                          account_name: pendingRow.new_account_name,
                          created_at: pendingRow.created_at,
                      }
                    : null,
                transactions,
                withdrawals: withdrawalsRes.data || [],
            },
        };
    }

    async resolveStorePayoutAccount(accountNumber: string, bankCode: string) {
        const resolved = await seerbitService.resolveAccount(
            accountNumber.toString().trim(),
            bankCode.toString().trim(),
        );
        if (!resolved) {
            return { success: false, message: 'Could not resolve bank account', data: null };
        }
        return { success: true, message: 'Account resolved', data: resolved };
    }

    async setStorePayoutBank(
        id: string,
        details: { bankName: string; bankCode: string; accountNumber: string; accountName: string },
        audit: { actor: AuditActor; reason: string },
    ) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) {
            return { success: false, message: 'A note is required (min 3 characters)', data: null };
        }
        const updated = await merchantOnboarding.savePayoutAccount(id, details, audit.actor.id);
        await writeAuditLog({
            action: 'update',
            entityType: 'merchant',
            entityId: id,
            entityLabel: updated.name || id,
            reason,
            after: sanitizeForAudit({
                bank_name: details.bankName,
                account_number: maskAccountNumber(details.accountNumber),
                account_name: details.accountName,
                pending_bank_change: (updated as any).pending_bank_change,
            }),
            actor: audit.actor,
        }).catch(() => {});
        return {
            success: true,
            message: (updated as any).pending_bank_change
                ? 'Bank change submitted for review'
                : 'Payout bank updated',
            data: updated,
        };
    }

    async refreshStoreVirtualAccount(id: string, audit: { actor: AuditActor; reason: string }) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) {
            return { success: false, message: 'A note is required (min 3 characters)', data: null };
        }
        const { data: store, error } = await supabase
            .from('merchants')
            .select('id, name, user_id')
            .eq('id', id)
            .maybeSingle();
        if (error || !store?.user_id) {
            return { success: false, message: error?.message || 'Store not found', data: null };
        }
        const wallet = await walletService.refreshVirtualAccount(store.user_id);
        await writeAuditLog({
            action: 'update',
            entityType: 'merchant',
            entityId: id,
            entityLabel: store.name || id,
            reason,
            after: sanitizeForAudit({ wallet_id: wallet?.id }),
            actor: audit.actor,
        }).catch(() => {});
        return { success: true, message: 'Virtual account refreshed', data: wallet };
    }

    async getStore(id: string) {
        const { data, error } = await supabase
            .from('merchants')
            .select(`
                *,
                user:users!merchants_user_id_fkey(id, first_name, last_name, phone, email, avatar_url)
            `)
            .eq('id', id)
            .single();

        if (error) return { success: false, message: error.message, data: null };

        const [productsRes, ordersRes, deliveredRes] = await Promise.all([
            supabase
                .from('products')
                .select(
                    'id, name, price, image_url, images, is_available, stock_quantity, category_id, created_at',
                    { count: 'exact' },
                )
                .eq('merchant_id', id)
                .order('created_at', { ascending: false })
                .limit(50),
            supabase
                .from('orders')
                .select('*', { count: 'exact', head: true })
                .eq('merchant_id', id),
            supabase
                .from('orders')
                .select('total_price', { count: 'exact' })
                .eq('merchant_id', id)
                .eq('status', 'delivered')
                .limit(500),
        ]);

        const revenue = (deliveredRes.data || []).reduce(
            (sum: number, o: { total_price?: number | string }) => sum + (Number(o.total_price) || 0),
            0,
        );

        return {
            success: true,
            data: {
                ...data,
                products: productsRes.data || [],
                product_count: productsRes.count ?? (productsRes.data || []).length,
                order_count: ordersRes.count || 0,
                delivered_count: deliveredRes.count || 0,
                gross_sales: revenue,
            },
        };
    }

    async updateStoreStatus(
        id: string,
        status: string,
        reason?: string | null,
        audit?: { actor: AuditActor; reason: string },
        force = false,
    ) {
        const normalized = String(status || '').trim().toLowerCase();

        const { data: existing, error: getErr } = await supabase
            .from('merchants')
            .select('*')
            .eq('id', id)
            .single();
        if (getErr || !existing) {
            return { success: false, message: getErr?.message || 'Merchant not found', data: null };
        }

        const updates: Record<string, unknown> = {};
        const isVerifyAction = normalized === 'verified' || normalized === 'active' || normalized === 'approved';
        const wasAlreadyVerified = Boolean(existing.verified_at) || String(existing.status || '').toLowerCase() === 'verified';
        // Set when an admin force-verifies a store that has not passed the KYC checks.
        let forcedReason: string | null = null;

        if (isVerifyAction) {
            if (!existing.verified_at && !force) {
                const check = isVerificationComplete(existing);
                if (!check.ok) {
                    return {
                        success: false,
                        message: `Cannot verify — missing: ${check.missing.join(', ')}`,
                        data: null,
                    };
                }
            }
            if (!existing.verified_at && !force) {
                // A merchant with a physical store is verified after its inspection is completed.
                const { data: kycRow } = await supabase
                    .from('merchant_verifications')
                    .select('has_physical_store, inspection_status')
                    .eq('merchant_id', id)
                    .order('created_at', { ascending: false })
                    .limit(1)
                    .maybeSingle();
                const blocked = inspectionBlocksVerification(kycRow);
                if (blocked) return { success: false, message: blocked, data: null };
            }
            if (!existing.verified_at && force) {
                forcedReason = requireAuditReason(reason) || requireAuditReason(audit?.reason);
                if (!forcedReason) {
                    return {
                        success: false,
                        message: 'Forcing verification requires a reason (min 3 characters)',
                        data: null,
                    };
                }
            }
            updates.status = 'verified';
            updates.verification_status = 'verified';
            updates.verified = true;
            updates.verified_at = existing.verified_at || new Date().toISOString();
            updates.verification_rejection_reason = null;
        } else if (normalized === 'rejected' || normalized === 'denied') {
            const why = requireAuditReason(reason);
            if (!why) {
                return { success: false, message: 'A decline reason is required (min 3 characters)', data: null };
            }
            updates.status = 'rejected';
            updates.verification_status = 'rejected';
            updates.verified = false;
            updates.verification_rejection_reason = why;
        } else if (normalized === 'unverified') {
            // Revoking verification must clear both flags together (see merchants_verified_matches_status).
            updates.status = 'unverified';
            updates.verification_status = 'unverified';
            updates.verified = false;
        } else if (normalized === 'suspended') {
            const why = requireAuditReason(reason);
            if (!why) {
                return {
                    success: false,
                    message: 'A suspension reason is required (min 3 characters)',
                    data: null,
                };
            }
            updates.status = 'suspended';
            updates.is_online = false;
        } else {
            updates.status = normalized;
        }

        let { data, error } = await supabase
            .from('merchants')
            .update(updates)
            .eq('id', id)
            .select()
            .single();

        if (
            error &&
            ((error as any).code === 'PGRST204' ||
                error.message?.includes('verified') ||
                error.message?.includes('verification_status'))
        ) {
            const fallbackUpdates = { ...updates };
            delete fallbackUpdates.verified;
            if (error.message?.includes('verification_status')) {
                delete fallbackUpdates.verification_status;
            }
            const retry = await supabase
                .from('merchants')
                .update(fallbackUpdates)
                .eq('id', id)
                .select()
                .single();
            data = retry.data;
            error = retry.error;
        }

        if (error) return { success: false, message: error.message, data: null };

        // Keep the KYC record in step with the store decision so the admin sees one truth.
        if (isVerifyAction) {
            await this.syncMerchantVerification(id, 'verified', null);
        } else if (normalized === 'rejected' || normalized === 'denied') {
            await this.syncMerchantVerification(id, 'rejected', requireAuditReason(reason));
        }

        if (audit?.actor) {
            const auditReason =
                forcedReason ||
                normalized === 'suspended' ||
                normalized === 'rejected' ||
                normalized === 'denied'
                    ? forcedReason || requireAuditReason(reason)
                    : requireAuditReason(audit.reason) || 'Status updated via admin';
            if (auditReason) {
                await writeAuditLog({
                    action: 'update',
                    entityType: 'merchant',
                    entityId: id,
                    entityLabel: data.name,
                    reason: auditReason,
                    before: sanitizeForAudit(existing),
                    after: sanitizeForAudit(data),
                    actor: audit.actor,
                });
            }
        }

        if (isVerifyAction && (!wasAlreadyVerified || force)) {
            await this.notifyMerchantVerified(data).catch((err) => {
                console.warn('[updateStoreStatus] Failed to send verification notifications:', err?.message || err);
            });
        }

        return { success: true, message: 'Store status updated', data };
    }

    /**
     * Mirror a store decision onto its newest merchant_verifications (KYC) row.
     * Non-blocking: the store status change has already been committed.
     */
    private async syncMerchantVerification(
        merchantId: string,
        status: 'verified' | 'rejected',
        rejectionReason: string | null,
    ): Promise<void> {
        try {
            const { data: latest, error: findErr } = await supabase
                .from('merchant_verifications')
                .select('id')
                .eq('merchant_id', merchantId)
                .order('created_at', { ascending: false })
                .limit(1)
                .maybeSingle();

            if (findErr) {
                console.warn('[syncMerchantVerification] lookup failed:', findErr.message);
                return;
            }
            if (!latest) return; // store was created by admin without a KYC submission

            const { error: updErr } = await supabase
                .from('merchant_verifications')
                .update({
                    status,
                    rejection_reason: status === 'rejected' ? rejectionReason : null,
                    updated_at: new Date().toISOString(),
                })
                .eq('id', latest.id);

            if (updErr) console.warn('[syncMerchantVerification] update failed:', updErr.message);
        } catch (err: any) {
            console.warn('[syncMerchantVerification] unexpected error:', err?.message || err);
        }
    }

    private async notifyMerchantVerified(store: any): Promise<void> {
        let owner: { email?: string | null; phone?: string | null; first_name?: string | null } | null = null;
        if (store.user_id) {
            const { data: userData } = await supabase
                .from('users')
                .select('email, phone, first_name')
                .eq('id', store.user_id)
                .maybeSingle();
            owner = userData;
        }

        const storeName = store.name || 'your store';
        const ownerName = owner?.first_name?.trim() || storeName;
        const targetEmail = owner?.email || store.contact_email || store.email;
        const targetPhone = owner?.phone || store.phone || store.contact_phone;

        if (targetPhone) {
            const termiiApiKey = process.env.TERMII_API_KEY;
            if (termiiApiKey) {
                try {
                    const cleanPhone = String(targetPhone).startsWith('+')
                        ? String(targetPhone).substring(1)
                        : (String(targetPhone).startsWith('0') ? '234' + String(targetPhone).substring(1) : String(targetPhone));
                    await axios.post('https://api.ng.termii.com/api/sms/send', {
                        to: cleanPhone,
                        from: process.env.TERMII_SENDER_ID || 'N-Alert',
                        sms: `Congratulations! Your Sendo store "${storeName}" has been verified. You can now go online and start selling on Sendo!`,
                        type: 'plain',
                        channel: 'generic',
                        api_key: termiiApiKey,
                    });
                } catch (smsErr: any) {
                    console.error('[MERCHANT VERIFIED SMS] Termii error:', smsErr.response?.data || smsErr.message);
                }
            } else {
                console.warn(`[MERCHANT VERIFIED SMS] TERMII_API_KEY missing; skipped SMS to ${targetPhone}`);
            }
        }

        if (targetEmail) {
            const emailService = new EmailService();
            await emailService.sendEmail(
                targetEmail,
                `Your Store ${storeName} Is Now Verified on Sendo!`,
                `<p>Hello ${ownerName},</p>
                 <p>Great news! Your store <strong>${storeName}</strong> has been verified by the Sendo team.</p>
                 <p>You can now go online in the Sendo Vendor app and start receiving orders and selling on the platform.</p>
                 <p>Welcome aboard,<br/>The Sendo Team</p>`
            );
        }
    }

    async updateStore(
        id: string,
        updates: Record<string, any>,
        audit: { actor: AuditActor; reason: string },
    ) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) {
            return { success: false, message: 'A note is required (min 3 characters)', data: null };
        }

        const { data: existing, error: getErr } = await supabase
            .from('merchants')
            .select('*')
            .eq('id', id)
            .single();
        if (getErr || !existing) {
            return { success: false, message: getErr?.message || 'Merchant not found', data: null };
        }

        const patch: Record<string, unknown> = {};
        const stringFields = [
            'name', 'type', 'status', 'first_name', 'last_name', 'phone', 'contact_email',
            'address', 'city', 'state', 'postal_code', 'country', 'description',
            'logo_url', 'banner_url', 'opening_time', 'closing_time',
            'verification_rejection_reason', 'area', 'secondary_phone',
        ] as const;
        for (const key of stringFields) {
            if (updates[key] !== undefined) {
                const v = updates[key];
                patch[key] = v === null || v === '' ? null : String(v).trim();
            }
        }
        if (updates.email !== undefined && updates.contact_email === undefined) {
            patch.contact_email = updates.email ? String(updates.email).trim() : null;
        }
        if (updates.latitude !== undefined) {
            const n = Number(updates.latitude);
            patch.latitude = Number.isFinite(n) ? n : null;
        }
        if (updates.longitude !== undefined) {
            const n = Number(updates.longitude);
            patch.longitude = Number.isFinite(n) ? n : null;
        }
        if (updates.discount !== undefined) {
            const d = Number(updates.discount);
            if (!Number.isFinite(d) || d < 0 || d > 100) {
                return { success: false, message: 'Discount must be a number from 0 to 100', data: null };
            }
            patch.discount = Math.round(d * 100) / 100;
        }
        if (updates.delivery_radius !== undefined) {
            patch.delivery_radius = Number(updates.delivery_radius) || null;
        }
        if (updates.preparation_time !== undefined) {
            patch.preparation_time = Number(updates.preparation_time) || null;
        }
        if (updates.delivery_fee !== undefined) {
            patch.delivery_fee = Number(updates.delivery_fee) || null;
        }
        if (updates.is_pickup_only !== undefined) patch.is_pickup_only = Boolean(updates.is_pickup_only);
        if (updates.fulfillment_modes !== undefined) {
            const mode = String(updates.fulfillment_modes).toLowerCase();
            if (['pickup', 'delivery', 'both'].includes(mode)) {
                patch.fulfillment_modes = mode;
                patch.is_pickup_only = mode === 'pickup';
            }
        }
        if (updates.state !== undefined) patch.state = normalizeStateName(updates.state);
        if (updates.service_areas !== undefined) patch.service_areas = normalizeServiceAreas(updates.service_areas);
        if (updates.categories !== undefined) {
            const categories = normalizeCategories(updates.categories);
            if (categories.length > 0) {
                patch.categories = categories;
                // `type` stays in step with the first category, like the vendor app.
                if (updates.type === undefined) patch.type = categories[0];
            }
        }
        if (updates.timezone !== undefined) {
            if (!isValidTimezone(updates.timezone)) {
                return { success: false, message: 'timezone must be a valid IANA zone, e.g. Africa/Lagos', data: null };
            }
            patch.timezone = String(updates.timezone).trim();
        }
        if (updates.is_online !== undefined) patch.is_online = Boolean(updates.is_online);
        if (updates.active_days !== undefined) patch.active_days = updates.active_days;
        if (updates.off_days !== undefined) patch.off_days = updates.off_days;
        if (typeof patch.type === 'string') {
            const t = String(patch.type).toLowerCase();
            if (!ALLOWED_MERCHANT_TYPES.includes(t as (typeof ALLOWED_MERCHANT_TYPES)[number])) {
                return {
                    success: false,
                    message: `type must be one of: ${ALLOWED_MERCHANT_TYPES.join(', ')}`,
                    data: null,
                };
            }
            patch.type = t;
        }

        if (Object.keys(patch).length === 0) {
            return { success: false, message: 'No fields to update', data: null };
        }

        const warnings: string[] = [];
        const nextLat = patch.latitude !== undefined ? patch.latitude : existing.latitude;
        const nextLng = patch.longitude !== undefined ? patch.longitude : existing.longitude;
        if (nextLat == null || nextLng == null) {
            // Still no pin after this edit: look the address up instead of leaving the merchant unreachable.
            const found = await geocodeAddress({
                address: (patch.address as string | null | undefined) ?? existing.address,
                area: (patch.area as string | null | undefined) ?? existing.area,
                city: (patch.city as string | null | undefined) ?? existing.city,
                state: (patch.state as string | null | undefined) ?? existing.state,
            });
            if (found) {
                patch.latitude = found.latitude;
                patch.longitude = found.longitude;
            } else {
                warnings.push('The address could not be placed on the map. Pin the merchant before verifying it.');
            }
        }

        patch.updated_at = new Date().toISOString();

        const { data, error } = await supabase
            .from('merchants')
            .update(patch)
            .eq('id', id)
            .select(`
                *,
                user:users!merchants_user_id_fkey(id, first_name, last_name, phone, email, avatar_url)
            `)
            .single();

        if (error) return { success: false, message: error.message, data: null };

        await writeAuditLog({
            action: 'update',
            entityType: 'merchant',
            entityId: id,
            entityLabel: data.name,
            reason,
            before: sanitizeForAudit(existing),
            after: sanitizeForAudit(data),
            actor: audit.actor,
        });

        return { success: true, message: 'Merchant updated', data, warnings };
    }

    async deleteStore(id: string, audit: { actor: AuditActor; reason: string }) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) {
            return { success: false, message: 'A note is required (min 3 characters)', data: null };
        }

        const { data: existing, error: getErr } = await supabase
            .from('merchants')
            .select('*')
            .eq('id', id)
            .single();
        if (getErr || !existing) {
            return { success: false, message: getErr?.message || 'Merchant not found', data: null };
        }

        const { error } = await supabase.from('merchants').delete().eq('id', id);
        if (error) return { success: false, message: error.message, data: null };

        await writeAuditLog({
            action: 'delete',
            entityType: 'merchant',
            entityId: id,
            entityLabel: existing.name,
            reason,
            before: sanitizeForAudit(existing),
            actor: audit.actor,
        });

        return { success: true, message: 'Merchant deleted', data: null };
    }

    async bulkCreateStores(rows: CreateStoreInput[]) {
        if (!Array.isArray(rows) || rows.length === 0) {
            return { success: false, message: 'rows array is required', data: null };
        }
        const errors: Array<{ row: number; message: string }> = [];
        let succeeded = 0;
        for (let i = 0; i < rows.length; i++) {
            const result = await this.createStore(rows[i]);
            if (result.success) succeeded += 1;
            else errors.push({ row: i + 1, message: result.message || 'Failed to create merchant' });
        }
        return {
            success: true,
            message: `Imported ${succeeded} of ${rows.length} merchants`,
            data: { total: rows.length, succeeded, failed: rows.length - succeeded, errors },
        };
    }
}
