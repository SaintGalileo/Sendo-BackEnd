import { supabase } from '../../config/supabase';
import { LAGOS_TIMEZONE, lagosDateKey } from '../../common/utils/lagosTime';
import { MerchantEarningsService } from '../merchant/earnings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { decideApproval, isComplete } from '../../common/utils/twoPersonApproval';
import { type AuditActor, writeAuditLog } from './admin.audit';
import { bankChangeService } from './bankChange.service';
import { recordLedgerEntry } from './ledger.service';
import { payoutService } from './payout.service';
import { cityAdminService } from './cityAdmin.service';
import { payoutsEnabled } from '../../common/utils/payout';
import { pendingDebitAdjustmentTotal } from '../payments/withdrawalHolds';
import {
    fetchRentalProviderWiseReport,
    fetchRentalProviderWiseTaxesReport,
    fetchRentalTransactionReport,
    fetchRentalTripReport,
    fetchRentalVehicleReport,
    type RentalReportQuery,
} from './admin.rental.reports';
import { merchantIdsForScope, normalizeScope } from './admin.scope';
import {
    applyLagosDateRange,
    merchantTypeLabel,
    normalizeLagosDateBounds,
    num,
    paginateArray,
    resolveEffectiveMerchantIds,
    resolveOrderStatuses,
    round2,
    type ReportFilters,
} from './admin.reports.helpers';

interface PaginationFilters {
    page?: number;
    limit?: number;
    dateFrom?: string;
    dateTo?: string;
    from?: string;
    to?: string;
    status?: string;
    type?: string;
    zone?: string;
    city?: string;
    state?: string;
    module?: string;
    merchant_id?: string;
    courier_id?: string;
    payment_method?: string;
    search?: string;
}

type EmptyList = {
    success: true;
    data: unknown[];
    message: string;
    summary?: Record<string, unknown>;
    pagination?: { page: number; limit: number; total: number; totalPages: number };
};

function buildPagination(page = 1, limit = 20) {
    const safePage = Math.max(Math.floor(Number(page) || 1), 1);
    const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 20), 1), 2000);
    const from = (safePage - 1) * safeLimit;
    const to = from + safeLimit - 1;
    return { from, to, page: safePage, limit: safeLimit };
}

function emptyList(message: string, page = 1, limit = 20, summary?: Record<string, unknown>): EmptyList {
    return {
        success: true,
        data: [],
        message,
        ...(summary ? { summary } : {}),
        pagination: { page, limit, total: 0, totalPages: 0 },
    };
}

function isMissingRelation(error: { code?: string; message?: string } | null | undefined): boolean {
    if (!error) return false;
    const msg = String(error.message || '').toLowerCase();
    return (
        error.code === '42P01' ||
        error.code === '42703' ||
        error.code === 'PGRST205' ||
        error.code === 'PGRST204' ||
        msg.includes('does not exist') ||
        msg.includes('could not find') ||
        msg.includes('schema cache')
    );
}

function merchantName(row: Record<string, unknown>): string {
    const m = row.merchant as { name?: string } | null | undefined;
    return String(m?.name ?? row.store_name ?? row.merchant_name ?? row.provider ?? '—');
}

/** Prefer canonical `total_price`; keep legacy aliases as fallback. */
function orderTotal(row: Record<string, unknown>): number {
    return num(row.total_price ?? row.total_amount ?? row.total ?? row.amount);
}

function orderTax(row: Record<string, unknown>): number {
    return num(row.tax_amount ?? row.tax ?? row.vat ?? row.vat_amount);
}

function orderDeliveryFee(row: Record<string, unknown>): number {
    return num(row.delivery_fee ?? row.deliveryFee ?? row.fee);
}

function orderStatus(row: Record<string, unknown>): string {
    return String(row.status ?? row.order_status ?? '—');
}

function sanitizePostgrestTerm(raw?: string): string {
    return String(raw || '').trim().replace(/[%,()]/g, '');
}

async function resolveReportMerchantIds(filters: ReportFilters): Promise<string[] | null> {
    if (filters.module?.toLowerCase() === 'parcel') {
        const { city, state } = normalizeScope({
            city: filters.city,
            state: filters.state,
            zone: filters.zone,
        });
        let q = supabase.from('merchants').select('id').eq('type', 'parcel');
        if (city) q = q.eq('city', city);
        if (state) q = q.eq('state', state);
        const { data } = await q;
        const parcelIds = (data || []).map((r: { id: string }) => r.id);
        return resolveEffectiveMerchantIds(parcelIds, filters.merchant_id);
    }

    const scopeIds = await merchantIdsForScope({
        module: filters.module,
        city: filters.city,
        state: filters.state,
        zone: filters.zone,
    });
    return resolveEffectiveMerchantIds(scopeIds, filters.merchant_id);
}

type DisbursementClass = 'pending' | 'processing' | 'completed' | 'failed';

/** Released withdrawals, shown on the disbursement lists and report. */
function classifyDisbursement(row: { status?: unknown; payout_status?: unknown }): DisbursementClass {
    const payout = String(row.payout_status || '').toLowerCase();
    const status = String(row.status || '').toLowerCase();
    if (payout === 'failed' || payout === 'reversed' || payout === 'needs_otp') return 'failed';
    if (payout === 'success' || status === 'paid') return 'completed';
    if (payout === 'processing' || payout === 'unknown') return 'processing';
    return 'pending';
}

function disbursementStatusMatches(classified: DisbursementClass, filter?: string): boolean {
    const st = String(filter || '').trim().toLowerCase();
    if (!st || st === 'all') return true;
    if (st === 'partially_completed' || st === 'processing') return classified === 'processing';
    if (st === 'canceled' || st === 'cancelled' || st === 'failed' || st === 'rejected') return classified === 'failed';
    if (st === 'completed' || st === 'paid' || st === 'success') return classified === 'completed';
    if (st === 'pending' || st === 'approved') return classified === 'pending';
    return classified === st;
}

function emptyDisbursementSummary() {
    return {
        totalCount: 0,
        totalAmount: 0,
        pendingCount: 0,
        pendingAmount: 0,
        completedCount: 0,
        completedAmount: 0,
        failedCount: 0,
        failedAmount: 0,
    };
}

function summarizeDisbursements(rows: Array<{ status?: unknown; amount?: unknown }>) {
    const summary = emptyDisbursementSummary();
    for (const row of rows) {
        const st = String(row.status || '');
        const amt = num(row.amount);
        summary.totalCount += 1;
        summary.totalAmount += amt;
        if (st === 'pending' || st === 'processing') {
            summary.pendingCount += 1;
            summary.pendingAmount += amt;
        } else if (st === 'completed') {
            summary.completedCount += 1;
            summary.completedAmount += amt;
        } else if (st === 'failed') {
            summary.failedCount += 1;
            summary.failedAmount += amt;
        }
    }
    summary.totalAmount = round2(summary.totalAmount);
    summary.pendingAmount = round2(summary.pendingAmount);
    summary.completedAmount = round2(summary.completedAmount);
    summary.failedAmount = round2(summary.failedAmount);
    return summary;
}

function payoutNote(row: Record<string, unknown>, classified: DisbursementClass): string | null {
    const err = String(row.payout_error || '').trim();
    if (classified === 'failed') return err || 'The transfer did not go through.';
    if (classified === 'processing') return 'Paystack transfer is in progress.';
    if (classified === 'completed' && String(row.payout_status || '') === 'success') return 'Paid through Paystack.';
    if (classified === 'completed') return 'Marked paid after the transfer.';
    if (String(row.status || '').toLowerCase() === 'approved') return 'Approved and waiting for the transfer.';
    if (String(row.status || '').toLowerCase() === 'pending') {
        return 'This request has not been released yet. It is still on Withdrawal Requests.';
    }
    return err || null;
}

function reportScopeSet(value?: string): boolean {
    return Boolean(value && value !== 'all');
}

function applyDateRange<
    T extends {
        gte: (col: string, val: string) => T;
        lt: (col: string, val: string) => T;
        lte: (col: string, val: string) => T;
    },
>(query: T, dateFrom?: string, dateTo?: string): T {
    return applyLagosDateRange(query, dateFrom, dateTo, 'created_at');
}

async function getKvList(key: string): Promise<Record<string, unknown>[]> {
    const { data, error } = await supabase.from('admin_settings').select('value').eq('key', key).maybeSingle();
    if (error || !data) return [];
    return Array.isArray(data.value) ? (data.value as Record<string, unknown>[]) : [];
}

/** Try `withdrawals` then `withdraw_requests`; filter store vs courier via type/role. */
async function queryWithdrawTable(
    type: 'store' | 'courier',
    filters: PaginationFilters,
) {
    const { from, to, page, limit } = buildPagination(filters.page, filters.limit);
    const dateFrom = filters.from || filters.dateFrom;
    const dateTo = filters.to || filters.dateTo;
    const tables = ['withdrawals', 'withdraw_requests'] as const;
    const typeValues =
        type === 'store'
            ? ['store', 'merchant', 'vendor', 'restaurant']
            : ['courier', 'delivery', 'deliveryman', 'rider'];

    for (const table of tables) {
        // Prefer explicit type column
        let typedQuery = supabase
            .from(table)
            .select('*', { count: 'exact' })
            .in('type', typeValues)
            .order('created_at', { ascending: false })
            .range(from, to);

        typedQuery = applyDateRange(typedQuery, dateFrom, dateTo);
        if (filters.status && filters.status !== 'all') typedQuery = typedQuery.eq('status', filters.status);

        const typed = await typedQuery;
        if (!typed.error) {
            const total = typed.count || 0;
            return {
                success: true as const,
                data: typed.data || [],
                pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 0 },
            };
        }

        // Column may be `role` instead of `type`
        if (!isMissingRelation(typed.error)) {
            let roleQuery = supabase
                .from(table)
                .select('*', { count: 'exact' })
                .in('role', typeValues)
                .order('created_at', { ascending: false })
                .range(from, to);

            roleQuery = applyDateRange(roleQuery, dateFrom, dateTo);
            if (filters.status && filters.status !== 'all') roleQuery = roleQuery.eq('status', filters.status);

            const roleResult = await roleQuery;
            if (!roleResult.error) {
                const total = roleResult.count || 0;
                return {
                    success: true as const,
                    data: roleResult.data || [],
                    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 0 },
                };
            }

            // Table exists but filter columns missing — return unfiltered page with honest message
            if (!isMissingRelation(roleResult.error)) {
                let fallback = supabase
                    .from(table)
                    .select('*', { count: 'exact' })
                    .order('created_at', { ascending: false })
                    .range(from, to);
                fallback = applyDateRange(fallback, dateFrom, dateTo);
                const fb = await fallback;
                if (!fb.error) {
                    const total = fb.count || 0;
                    return {
                        success: true as const,
                        data: fb.data || [],
                        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 0 },
                        message: `Could not filter ${table} by ${type}; returned unfiltered rows`,
                    };
                }
            }
        }
    }

    return emptyList('Withdrawals / withdraw_requests table not available yet', page, limit);
}

export class AdminTransactionsService {
    async getTransactionReport(dateFrom?: string, dateTo?: string) {
        let query = supabase
            .from('orders')
            .select('total_price, delivery_fee, courier_earning, courier_id, platform_commission, status, payment_status, payment_method, created_at')
            .eq('status', 'delivered');

        query = applyDateRange(query, dateFrom, dateTo);

        const { data, error } = await query;
        if (error) return { success: false, message: error.message, data: null };

        const totalRevenue = round2((data || []).reduce((s, o) => s + orderTotal(o as Record<string, unknown>), 0));
        const totalDeliveryFees = round2(
            (data || []).reduce((s, o) => s + orderDeliveryFee(o as Record<string, unknown>), 0),
        );
        const adminCommission = round2(
            (data || []).reduce((s, o: any) => {
                if (o.platform_commission != null) return s + num(o.platform_commission);
                if (!o.courier_id && num(o.delivery_fee) === 0) return s;
                return s + Math.max(0, num(o.delivery_fee) - num(o.courier_earning));
            }, 0),
        );

        return {
            success: true,
            data: {
                totalRevenue,
                totalDeliveryFees,
                totalOrders: data?.length || 0,
                adminCommission,
            },
        };
    }

    async getWithdrawRequests(type: 'store' | 'courier', page = 1, limit = 20) {
        return queryWithdrawTable(type, { page, limit });
    }

    async getAccountTransactions(filters: PaginationFilters) {
        const { page, limit } = buildPagination(filters.page, filters.limit);
        const dateFrom = filters.from || filters.dateFrom;
        const dateTo = filters.to || filters.dateTo;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const applyFilters = (q: any): any => {
            let next = applyDateRange(q, dateFrom, dateTo);
            if (filters.status && filters.status !== 'all') {
                next = next.eq('status', filters.status.toLowerCase());
            }
            if (filters.type && filters.type !== 'all') {
                const t = sanitizePostgrestTerm(filters.type.toLowerCase());
                if (t === 'courier' || t === 'store') {
                    next = next.or(`type.eq.${t},source_type.eq.${t}`);
                } else if (t) {
                    next = next.eq('type', t);
                }
            }
            if (filters.search) {
                const s = sanitizePostgrestTerm(filters.search);
                if (s) {
                    next = next.or(
                        `collect_from.ilike.%${s}%,source_name.ilike.%${s}%,reference.ilike.%${s}%,note.ilike.%${s}%,description.ilike.%${s}%`,
                    );
                }
            }
            return next;
        };

        const rawQuery = applyFilters(
            supabase
                .from('transactions')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(2000),
        ) as PromiseLike<{ data: Array<Record<string, unknown>> | null; error: { message?: string } | null }>;

        const { data: rawRows, error: listErr } = await rawQuery;

        if (listErr) {
            return emptyList('Transactions table not available yet', page, limit, {
                totalCount: 0,
                totalAmount: 0,
                courierAmount: 0,
                storeAmount: 0,
            });
        }

        const pmFilter = String(filters.payment_method || '').trim().toLowerCase();
        let filtered: Record<string, unknown>[] = (rawRows || []).map((r: Record<string, unknown>) => {
            const note = String(r.note || r.description || '');
            const inferredMethod =
                String(r.payment_method || '').trim() ||
                (note.includes('·') ? note.split('·')[0].trim() : '') ||
                'cash';
            return {
                ...r,
                payment_method: inferredMethod,
            };
        });

        if (pmFilter && pmFilter !== 'all') {
            filtered = filtered.filter(
                (r) => String(r.payment_method || '').toLowerCase() === pmFilter,
            );
        }

        const totalAmount = round2(filtered.reduce((s, r) => s + num(r.amount), 0));
        const courierAmount = round2(
            filtered
                .filter((r) => {
                    const t = String(r.type || r.source_type || '').toLowerCase();
                    return t === 'courier' || Boolean(r.courier_id);
                })
                .reduce((s, r) => s + num(r.amount), 0),
        );
        const storeAmount = round2(
            filtered
                .filter((r) => {
                    const t = String(r.type || r.source_type || '').toLowerCase();
                    return t === 'store' || Boolean(r.merchant_id);
                })
                .reduce((s, r) => s + num(r.amount), 0),
        );

        const paged = paginateArray(filtered, page, limit);
        return {
            success: true,
            data: paged.items,
            summary: {
                totalCount: filtered.length,
                totalAmount,
                courierAmount,
                storeAmount,
            },
            pagination: paged.pagination,
        };
    }

    async createAccountTransaction(body: Record<string, unknown>) {
        const amount = num(body.amount);
        if (!amount || amount <= 0) {
            return { success: false, message: 'Enter a valid positive amount', data: null };
        }

        const rawType = String(body.type ?? body.source_type ?? 'courier').trim().toLowerCase();
        const storeId = String(body.store_id ?? body.merchant_id ?? '').trim() || null;
        const courierId = String(body.courier_id ?? '').trim() || null;
        const paymentMethod = String(body.payment_method ?? body.method ?? '').trim() || null;
        const refText = String(body.reference ?? body.ref ?? '').trim() || null;

        let resolvedSourceName =
            String(body.source_name ?? body.sourceName ?? body.collect_from ?? body.collectFrom ?? '').trim() || null;
        let resolvedType = rawType || 'courier';

        if (storeId) {
            resolvedType = 'store';
            const { data: m } = await supabase.from('merchants').select('name').eq('id', storeId).maybeSingle();
            if (m?.name) resolvedSourceName = m.name;
        } else if (courierId) {
            resolvedType = 'courier';
            const { data: c } = await supabase
                .from('couriers')
                .select('name, user:users!couriers_user_id_fkey(first_name, last_name)')
                .eq('id', courierId)
                .maybeSingle();
            if (c) {
                const u = (c as any).user as { first_name?: string; last_name?: string } | null;
                resolvedSourceName =
                    String((c as any).name || '').trim() ||
                    `${u?.first_name || ''} ${u?.last_name || ''}`.trim() ||
                    resolvedSourceName;
            }
        }

        const noteCombined =
            String(body.note ?? '').trim() ||
            [paymentMethod, refText].filter(Boolean).join(' · ') ||
            'Cash collection';

        const payload: Record<string, unknown> = {
            amount,
            type: resolvedType,
            note: noteCombined,
            description: String(body.description ?? noteCombined),
            reference: refText,
            status: body.status ?? 'completed',
            collect_from: resolvedSourceName ?? resolvedType,
            source_name: resolvedSourceName ?? resolvedType,
            source_type: resolvedType,
            merchant_id: storeId,
            courier_id: courierId,
            payment_method: paymentMethod,
        };

        for (const key of Object.keys(payload)) {
            if (payload[key] === null || payload[key] === undefined) delete payload[key];
        }

        const { data, error } = await supabase
            .from('transactions')
            .insert(payload)
            .select('*')
            .maybeSingle();

        if (error) {
            if (isMissingRelation(error) && !error.message?.toLowerCase().includes('column')) {
                return {
                    success: false,
                    message: 'Transactions table not available yet',
                    data: null,
                };
            }
            const fallbackPayload: Record<string, unknown> = {
                amount,
                type: resolvedType,
                note: noteCombined,
                description: String(body.description ?? noteCombined),
                reference: refText,
                status: body.status ?? 'completed',
                collect_from: resolvedSourceName ?? resolvedType,
                source_name: resolvedSourceName ?? resolvedType,
                source_type: resolvedType,
            };
            for (const key of Object.keys(fallbackPayload)) {
                if (fallbackPayload[key] === null || fallbackPayload[key] === undefined) {
                    delete fallbackPayload[key];
                }
            }
            const retry = await supabase.from('transactions').insert(fallbackPayload).select('*').maybeSingle();
            if (retry.error) {
                return {
                    success: false,
                    message: retry.error.message || error.message,
                    data: null,
                };
            }
            return { success: true, data: retry.data };
        }

        return { success: true, data };
    }

    async getStoreWithdrawals(filters: PaginationFilters) {
        const { page, limit } = buildPagination(filters.page, filters.limit);
        const dateFrom = filters.from || filters.dateFrom;
        const dateTo = filters.to || filters.dateTo;

        const merchantIds = await resolveReportMerchantIds({
            zone: filters.zone,
            city: filters.city,
            state: filters.state,
            module: filters.module,
            merchant_id: filters.merchant_id,
        });
        if (merchantIds && merchantIds.length === 0) {
            return emptyList('No withdrawal requests match these filters', page, limit, {
                totalCount: 0,
                totalAmount: 0,
                pendingCount: 0,
                pendingAmount: 0,
                approvedCount: 0,
                approvedAmount: 0,
                paidCount: 0,
                paidAmount: 0,
                rejectedCount: 0,
                rejectedAmount: 0,
            });
        }

        let query = supabase
            .from('withdrawal_requests')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(2000);

        query = applyDateRange(query, dateFrom, dateTo);
        if (merchantIds) query = query.in('merchant_id', merchantIds);
        if (filters.status && filters.status !== 'all') {
            const st = filters.status.toLowerCase();
            if (st === 'approved_or_paid') query = query.in('status', ['approved', 'paid']);
            else if (st === 'rejected' || st === 'denied') query = query.in('status', ['rejected', 'denied']);
            else query = query.eq('status', st);
        }

        const res = await query;
        if (!res.error) {
            const rawRows = res.data || [];
            const ids = Array.from(new Set(rawRows.map((r: any) => r.merchant_id).filter(Boolean)));
            const merchantMap: Record<string, any> = {};
            if (ids.length > 0) {
                const { data: merchantsData } = await supabase
                    .from('merchants')
                    .select('id, name, phone, contact_email, logo_url, city, state')
                    .in('id', ids);
                for (const m of merchantsData || []) {
                    merchantMap[m.id] = m;
                }
            }

            let enriched = rawRows.map((r: any) => {
                const m = r.merchant_id ? merchantMap[r.merchant_id] : null;
                return {
                    ...r,
                    merchant: m?.name || r.merchant || r.store_name || r.account_name || 'Merchant',
                    store_name: m?.name || r.store_name || r.merchant || 'Merchant',
                    merchant_phone: m?.phone || null,
                    merchant_email: m?.contact_email || null,
                    merchant_logo: m?.logo_url || null,
                    zone: m ? [m.city, m.state].filter(Boolean).join(', ') : null,
                };
            });

            const q = String(filters.search || '').trim().toLowerCase();
            if (q) {
                enriched = enriched.filter((r: any) =>
                    [r.merchant, r.bank_name, r.account_number, r.account_name, r.zone]
                        .some((v) => String(v || '').toLowerCase().includes(q)),
                );
            }

            const summary = {
                totalCount: enriched.length,
                totalAmount: round2(enriched.reduce((s: number, r: any) => s + num(r.amount), 0)),
                pendingCount: 0,
                pendingAmount: 0,
                approvedCount: 0,
                approvedAmount: 0,
                paidCount: 0,
                paidAmount: 0,
                rejectedCount: 0,
                rejectedAmount: 0,
            };
            for (const r of enriched) {
                const s = String(r.status || '').toLowerCase();
                const amt = num(r.amount);
                if (s === 'pending') {
                    summary.pendingCount += 1;
                    summary.pendingAmount += amt;
                } else if (s === 'approved') {
                    summary.approvedCount += 1;
                    summary.approvedAmount += amt;
                } else if (s === 'paid') {
                    summary.paidCount += 1;
                    summary.paidAmount += amt;
                } else if (s === 'rejected' || s === 'denied') {
                    summary.rejectedCount += 1;
                    summary.rejectedAmount += amt;
                }
            }
            summary.pendingAmount = round2(summary.pendingAmount);
            summary.approvedAmount = round2(summary.approvedAmount);
            summary.paidAmount = round2(summary.paidAmount);
            summary.rejectedAmount = round2(summary.rejectedAmount);

            const paged = paginateArray(enriched, page, limit);
            return {
                success: true as const,
                data: paged.items,
                summary,
                pagination: paged.pagination,
            };
        }

        return queryWithdrawTable('store', filters);
    }

    async updateStoreWithdrawalStatus(
        id: string,
        status: string,
        reason?: string | null,
        actor?: AuditActor | null,
    ) {
        return this.decideWithdrawal('store', id, status, reason, actor);
    }

    /**
     * Shared by store and courier withdrawals.
     * Approving needs TWO different finance approvers: the first records an approval (no money moves),
     * the second releases the request. Rejecting needs one approver and a reason.
     */
    private async decideWithdrawal(
        kind: 'store' | 'courier',
        id: string,
        status: string,
        reason: string | null | undefined,
        actor: AuditActor | null | undefined,
    ) {
        const table = kind === 'store' ? 'withdrawal_requests' : 'courier_withdrawal_requests';
        const label = kind === 'store' ? 'Withdrawal request' : 'Courier withdrawal request';
        const fail = (message: string, extra: Record<string, unknown> = {}) => ({
            success: false as const,
            message,
            data: null,
            ...extra,
        });

        if (!actor?.id) return fail('Unauthorized', { statusCode: 401 });

        const normalized = String(status || '').trim().toLowerCase();
        if (!['approved', 'paid', 'rejected', 'denied', 'pending'].includes(normalized)) {
            return fail('Invalid withdrawal status');
        }
        const finalStatus = normalized === 'denied' ? 'rejected' : normalized;
        const note = reason && reason.trim() ? reason.trim() : null;

        const { data: existing, error: findErr } = await supabase.from(table).select('*').eq('id', id).maybeSingle();
        if (findErr || !existing) return fail(findErr?.message || `${label} not found`);

        const audit = async (action: string, extra: Record<string, unknown>, defaultReason: string) => {
            await writeAuditLog({
                action: 'update',
                entityType: kind === 'store' ? 'withdrawal_request' : 'courier_withdrawal_request',
                entityId: id,
                entityLabel: `${action} - ₦${Number(existing.amount || 0).toLocaleString('en-NG')}`,
                reason: note && note.length >= 3 ? note : defaultReason,
                before: { status: existing.status, first_approved_by: existing.first_approved_by ?? null },
                after: extra,
                actor,
            }).catch(() => undefined);
        };

        if (finalStatus === 'pending') {
            return fail('A request cannot be moved back to pending');
        }

        // Rejection: one approver, with a reason, only while still open.
        if (finalStatus === 'rejected') {
            if (isComplete(existing)) return fail('This request is already approved and cannot be rejected');
            if (!note || note.length < 3) return fail('A reason is required to reject a withdrawal');
            const { data, error } = await supabase
                .from(table)
                .update({ status: 'rejected', rejection_reason: note, updated_at: new Date().toISOString() })
                .eq('id', id)
                .select('*')
                .single();
            if (error) return fail(error.message);
            await audit('Rejected', { status: 'rejected' }, 'Withdrawal rejected');
            return { success: true, message: `${label} marked as rejected`, data };
        }

        // Marking an already two-person-approved request as paid (the bank transfer was completed).
        if (String(existing.status || '').toLowerCase() === 'approved' && finalStatus === 'paid') {
            if (payoutsEnabled() && ['processing', 'unknown'].includes(String(existing.payout_status || ''))) {
                return fail('A Paystack transfer is in progress for this request. Use "Check status" instead of marking it paid by hand.', {
                    statusCode: 409,
                });
            }
            const { data, error } = await supabase
                .from(table)
                .update({ status: 'paid', paid_at: new Date().toISOString(), updated_at: new Date().toISOString() })
                .eq('id', id)
                .eq('status', 'approved')
                .select('*')
                .single();
            if (error) return fail(error.message);
            await audit('Marked paid', { status: 'paid' }, 'Withdrawal marked as paid');
            return { success: true, message: `${label} marked as paid`, data };
        }

        // Hold approvals while the payee's bank details are being changed, so money cannot be sent to an account
        // that is in review or still cooling off.
        const ownerId = kind === 'store' ? existing.merchant_id : existing.courier_id;
        if (ownerId && (await bankChangeService.hasOpenChange(kind === 'store' ? 'merchant' : 'courier', ownerId))) {
            return fail('This payee has a bank account change in review. Resolve it in Bank Changes before approving a payout.', {
                statusCode: 409,
            });
        }

        const decision = decideApproval(existing, actor.id);

        if (decision.action === 'already_complete') {
            return { success: true, message: `${label} is already ${existing.status}`, data: existing };
        }
        if (decision.action === 'blocked') {
            return fail(decision.message, { statusCode: decision.code === 'self_approval' ? 403 : 400 });
        }

        // Two different super admins, or one super admin and the city admin for the payee's state.
        const signoff = await cityAdminService.checkWithdrawalSignoff(
            kind,
            existing,
            actor.id,
            decision.action === 'second' ? existing.first_approved_by : null,
        );
        if (!signoff.ok) return fail(signoff.message, { statusCode: 403 });

        const nowIso = new Date().toISOString();

        if (decision.action === 'first') {
            const { data, error } = await supabase
                .from(table)
                .update({ first_approved_by: actor.id, first_approved_at: nowIso, updated_at: nowIso })
                .eq('id', id)
                .eq('status', 'pending')
                .is('first_approved_by', null)
                .select('*')
                .single();
            if (error || !data) return fail(error?.message || 'This request was just updated by someone else. Refresh and try again.');
            await audit('First approval', { first_approved_by: actor.id }, 'First approval recorded');
            return {
                success: true,
                message: 'First approval recorded. Another super admin, or the city admin for this payee, must give the second approval before funds are released.',
                awaitingSecondApproval: true,
                data,
            };
        }

        // Second approval: check funds, claim the row, debit, record in the ledger.
        const amount = Number(existing.amount || 0);

        if (kind === 'courier' && existing.courier_id) {
            const [{ data: earnRows }, { data: paidRows }] = await Promise.all([
                supabase.from('courier_earnings').select('amount').eq('courier_id', existing.courier_id),
                supabase
                    .from('courier_withdrawal_requests')
                    .select('amount')
                    .eq('courier_id', existing.courier_id)
                    .in('status', ['approved', 'paid']),
            ]);
            const totalEarned = (earnRows || []).reduce((s, r: any) => s + Number(r.amount || 0), 0);
            const totalWithdrawn = (paidRows || []).reduce((s, r: any) => s + Number(r.amount || 0), 0);
            const pendingDebits = await pendingDebitAdjustmentTotal('courier', existing.courier_id);
            const available = Math.max(0, totalEarned - totalWithdrawn - pendingDebits);
            if (available < amount) {
                return fail(
                    `Insufficient courier balance (available: ₦${available.toLocaleString()}, requested: ₦${amount.toLocaleString()})`,
                );
            }
        }

        const claim = await supabase
            .from(table)
            .update({ status: 'approved', second_approved_by: actor.id, second_approved_at: nowIso, updated_at: nowIso })
            .eq('id', id)
            .eq('status', 'pending')
            .eq('first_approved_by', existing.first_approved_by)
            .select('*')
            .single();
        if (claim.error || !claim.data) {
            return fail(claim.error?.message || 'This request was just updated by someone else. Refresh and try again.');
        }

        if (kind === 'store' && existing.merchant_id) {
            try {
                const pendingDebits = await pendingDebitAdjustmentTotal('merchant', existing.merchant_id);
                const earnings = await new MerchantEarningsService().getOrCreateEarnings(existing.merchant_id);
                const stored = Number(earnings.current_balance || 0);
                if (stored - pendingDebits < amount) {
                    throw new Error(
                        `Insufficient merchant balance after pending adjustments (available: ₦${Math.max(0, stored - pendingDebits).toLocaleString()}, requested: ₦${amount.toLocaleString()})`,
                    );
                }
                await new MerchantEarningsService().debitBalance(existing.merchant_id, amount);
            } catch (debitErr: any) {
                // Undo the claim so the request can be retried once the balance is sorted out.
                await supabase
                    .from(table)
                    .update({ status: 'pending', second_approved_by: null, second_approved_at: null })
                    .eq('id', id);
                return fail(debitErr?.message || 'Failed to debit merchant earnings balance');
            }
        }

        await recordLedgerEntry({
            entryType: 'withdrawal_payout',
            partyType: kind === 'store' ? 'merchant' : 'courier',
            partyId: kind === 'store' ? existing.merchant_id : existing.courier_id,
            direction: 'debit',
            amount,
            withdrawalId: id,
            reference: `withdrawal:${id}:payout`,
            description: `Payout approved by two approvers to ${existing.bank_name || 'bank'} ${existing.account_number || ''}`.trim(),
            createdBy: actor.id,
        });
        await audit('Second approval', { status: 'approved', second_approved_by: actor.id }, 'Second approval, payout released');

        // With automatic payouts on, send the money now. The payee is told once Paystack confirms it.
        if (payoutsEnabled()) {
            const payout = await payoutService.run(kind, id, actor);
            return {
                success: true,
                message: payout.success
                    ? `${label} approved by two approvers. ${payout.message}`
                    : `${label} approved by two approvers, but the payout needs attention: ${payout.message}`,
                payout: { status: payout.payoutStatus ?? null, message: payout.message },
                data: payout.data || claim.data,
            };
        }

        const notify = kind === 'store' ? this.notifyWithdrawalApproved(claim.data) : this.notifyCourierWithdrawalApproved(claim.data);
        await notify.catch((err) => {
            console.warn('[decideWithdrawal] Notification warning:', err?.message || err);
        });

        return {
            success: true,
            message: `${label} approved by two approvers. Transfer the funds, then mark it as paid.`,
            data: claim.data,
        };
    }

    async notifyWithdrawalApproved(withdrawal: any): Promise<void> {
        const amountNum = Number(withdrawal.amount || 0);
        const formattedAmount = `₦${amountNum.toLocaleString('en-NG', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        })}`;
        const bankName = withdrawal.bank_name || 'your bank account';
        const accountNumber = withdrawal.account_number || '';
        const accountName = withdrawal.account_name || '';

        if (withdrawal.merchant_id) {
            const notificationsService = new NotificationsService();
            await notificationsService.sendPushNotificationToMerchant(
                withdrawal.merchant_id,
                'Payout Approved & Sent',
                `Your withdrawal of ${formattedAmount} to ${bankName}${accountNumber ? ` (${accountNumber})` : ''} has been processed.`,
                {
                    type: 'withdrawal_approved',
                    withdrawalId: withdrawal.id,
                    amount: amountNum,
                }
            );
        }

        let storeName = withdrawal.store_name || 'your store';
        let targetEmail = withdrawal.email || '';
        let firstName = '';

        if (withdrawal.merchant_id) {
            const { data: store } = await supabase
                .from('merchants')
                .select('name, contact_email, user_id')
                .eq('id', withdrawal.merchant_id)
                .maybeSingle();
            if (store) {
                storeName = store.name || storeName;
                targetEmail = targetEmail || store.contact_email || '';
                if (store.user_id) {
                    const { data: user } = await supabase
                        .from('users')
                        .select('email, first_name')
                        .eq('id', store.user_id)
                        .maybeSingle();
                    if (user) {
                        targetEmail = user.email || targetEmail;
                        firstName = user.first_name || '';
                    }
                }
            }
        }

        if (targetEmail) {
            const emailService = new EmailService();
            const greetingName = firstName.trim() || storeName;
            const dateStr = new Date().toLocaleDateString('en-NG', {
                year: 'numeric',
                month: 'short',
                timeZone: LAGOS_TIMEZONE,
                day: 'numeric',
            });
            await emailService.sendEmail(
                targetEmail,
                `Payout Processed — ${formattedAmount} Sent`,
                `<p>Hello ${greetingName},</p>
                 <p>Your withdrawal request for <strong>${storeName}</strong> has been approved and processed.</p>
                 <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;">
                   <tr><td style="padding: 8px 0; color: #64748B;">Amount</td><td style="padding: 8px 0; text-align: right; font-weight: 700; color: #0F172A;">${formattedAmount}</td></tr>
                   <tr><td style="padding: 8px 0; color: #64748B;">Bank</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${bankName}</td></tr>
                   <tr><td style="padding: 8px 0; color: #64748B;">Account Number</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${accountNumber || '—'}</td></tr>
                   <tr><td style="padding: 8px 0; color: #64748B;">Account Name</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${accountName || '—'}</td></tr>
                   <tr><td style="padding: 8px 0; color: #64748B;">Date</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${dateStr}</td></tr>
                 </table>
                 <p style="color: #64748B; font-size: 13px;">Your store earnings balance has been updated accordingly.</p>`
            );
        }
    }

    async getCourierWithdrawals(filters: PaginationFilters) {
        const { page, limit } = buildPagination(filters.page, filters.limit);
        const dateFrom = filters.from || filters.dateFrom;
        const dateTo = filters.to || filters.dateTo;

        let query = supabase
            .from('courier_withdrawal_requests')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(2000);

        query = applyDateRange(query, dateFrom, dateTo);
        if (filters.courier_id && filters.courier_id !== 'all') {
            query = query.eq('courier_id', filters.courier_id);
        }
        if (filters.status && filters.status !== 'all') {
            const st = filters.status.toLowerCase();
            if (st === 'approved_or_paid') query = query.in('status', ['approved', 'paid']);
            else if (st === 'rejected' || st === 'denied') query = query.in('status', ['rejected', 'denied']);
            else query = query.eq('status', st);
        }

        const res = await query;
        if (!res.error) {
            const rawRows = res.data || [];
            const userIds = Array.from(new Set(rawRows.map((r: any) => r.user_id).filter(Boolean)));
            const userMap: Record<string, any> = {};
            if (userIds.length > 0) {
                const { data: usersData } = await supabase
                    .from('users')
                    .select('id, first_name, last_name, phone, email')
                    .in('id', userIds);
                for (const u of usersData || []) {
                    userMap[u.id] = u;
                }
            }

            let enriched = rawRows.map((r: any) => {
                const u = r.user_id ? userMap[r.user_id] : null;
                const fullName = u
                    ? [u.first_name, u.last_name].filter(Boolean).join(' ').trim()
                    : '';
                return {
                    ...r,
                    name: fullName || r.account_name || 'Courier',
                    courier_name: fullName || r.account_name || 'Courier',
                    phone: u?.phone || r.phone || '—',
                    email: u?.email || null,
                };
            });

            const q = String(filters.search || '').trim().toLowerCase();
            if (q) {
                enriched = enriched.filter((r: any) =>
                    [r.name, r.courier_name, r.phone, r.bank_name, r.account_number, r.account_name]
                        .some((v) => String(v || '').toLowerCase().includes(q)),
                );
            }

            const summary = {
                totalCount: enriched.length,
                totalAmount: round2(enriched.reduce((s: number, r: any) => s + num(r.amount), 0)),
                pendingCount: 0,
                pendingAmount: 0,
                approvedCount: 0,
                approvedAmount: 0,
                paidCount: 0,
                paidAmount: 0,
                rejectedCount: 0,
                rejectedAmount: 0,
            };
            for (const r of enriched) {
                const s = String(r.status || '').toLowerCase();
                const amt = num(r.amount);
                if (s === 'pending') {
                    summary.pendingCount += 1;
                    summary.pendingAmount += amt;
                } else if (s === 'approved') {
                    summary.approvedCount += 1;
                    summary.approvedAmount += amt;
                } else if (s === 'paid') {
                    summary.paidCount += 1;
                    summary.paidAmount += amt;
                } else if (s === 'rejected' || s === 'denied') {
                    summary.rejectedCount += 1;
                    summary.rejectedAmount += amt;
                }
            }
            summary.pendingAmount = round2(summary.pendingAmount);
            summary.approvedAmount = round2(summary.approvedAmount);
            summary.paidAmount = round2(summary.paidAmount);
            summary.rejectedAmount = round2(summary.rejectedAmount);

            const paged = paginateArray(enriched, page, limit);
            return {
                success: true as const,
                data: paged.items,
                summary,
                pagination: paged.pagination,
            };
        }

        return queryWithdrawTable('courier', filters);
    }

    async updateCourierWithdrawalStatus(
        id: string,
        status: string,
        reason?: string | null,
        actor?: AuditActor | null,
    ) {
        return this.decideWithdrawal('courier', id, status, reason, actor);
    }

    async notifyCourierWithdrawalApproved(withdrawal: any): Promise<void> {
        const amountNum = Number(withdrawal.amount || 0);
        const formattedAmount = `₦${amountNum.toLocaleString('en-NG', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        })}`;
        const bankName = withdrawal.bank_name || 'your bank account';
        const accountNumber = withdrawal.account_number || '';
        const accountName = withdrawal.account_name || '';

        if (withdrawal.courier_id) {
            const notificationsService = new NotificationsService();
            await notificationsService.sendPushNotificationToCourier(
                withdrawal.courier_id,
                'Payout Approved & Sent',
                `Your withdrawal of ${formattedAmount} to ${bankName}${accountNumber ? ` (${accountNumber})` : ''} has been processed.`,
                {
                    type: 'withdrawal_approved',
                    withdrawalId: withdrawal.id,
                    amount: amountNum,
                }
            );
        }

        if (withdrawal.user_id) {
            const { data: user } = await supabase
                .from('users')
                .select('email, first_name')
                .eq('id', withdrawal.user_id)
                .maybeSingle();

            if (user?.email) {
                const emailService = new EmailService();
                const greetingName = user.first_name?.trim() || accountName || 'Rider';
                const dateStr = new Date().toLocaleDateString('en-NG', {
                    year: 'numeric',
                    month: 'short',
                timeZone: LAGOS_TIMEZONE,
                    day: 'numeric',
                });
                await emailService.sendEmail(
                    user.email,
                    `Payout Processed — ${formattedAmount} Sent`,
                    `<p>Hello ${greetingName},</p>
                     <p>Your courier withdrawal request has been approved and processed.</p>
                     <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;">
                       <tr><td style="padding: 8px 0; color: #64748B;">Amount</td><td style="padding: 8px 0; text-align: right; font-weight: 700; color: #0F172A;">${formattedAmount}</td></tr>
                       <tr><td style="padding: 8px 0; color: #64748B;">Bank</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${bankName}</td></tr>
                       <tr><td style="padding: 8px 0; color: #64748B;">Account Number</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${accountNumber || '—'}</td></tr>
                       <tr><td style="padding: 8px 0; color: #64748B;">Account Name</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${accountName || '—'}</td></tr>
                       <tr><td style="padding: 8px 0; color: #64748B;">Date</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${dateStr}</td></tr>
                     </table>
                     <p style="color: #64748B; font-size: 13px;">Your courier earnings balance has been updated accordingly.</p>`
                );
            }
        }
    }

    private async queryDisbursementsByType(
        kind: 'store' | 'courier',
        filters: ReportFilters,
    ) {
        const { page, limit } = buildPagination(filters.page, filters.limit);
        const blank = emptyDisbursementSummary();
        const table = kind === 'store' ? 'withdrawal_requests' : 'courier_withdrawal_requests';

        let merchantScope: string[] | null = null;
        if (kind === 'store') {
            merchantScope = await resolveReportMerchantIds(filters);
            if (merchantScope && merchantScope.length === 0) {
                return emptyList('No payouts match these filters', page, limit, blank);
            }
        }

        let query = supabase
            .from(table)
            .select('*')
            .in('status', ['approved', 'paid'])
            .order('created_at', { ascending: false })
            .limit(2000);

        query = applyDateRange(query, filters.from, filters.to);
        if (kind === 'store' && merchantScope) query = query.in('merchant_id', merchantScope);
        if (kind === 'courier' && filters.courier_id && filters.courier_id !== 'all') {
            query = query.eq('courier_id', filters.courier_id);
        }

        const { data, error } = await query;
        if (error) {
            return {
                success: false as const,
                message: error.message || 'Payouts could not be loaded',
                data: [] as unknown[],
                summary: blank,
                pagination: { page, limit, total: 0, totalPages: 0 },
            };
        }

        const rawRows = (data || []) as Record<string, unknown>[];
        const mIds = Array.from(new Set(rawRows.map((r) => String(r.merchant_id || '')).filter(Boolean)));
        const cIds = Array.from(new Set(rawRows.map((r) => String(r.courier_id || '')).filter(Boolean)));
        const userIds = Array.from(new Set(rawRows.map((r) => String(r.user_id || '')).filter(Boolean)));

        const [merchantsRes, couriersRes, usersRes] = await Promise.all([
            mIds.length > 0
                ? supabase.from('merchants').select('id, name, type, city, state').in('id', mIds)
                : Promise.resolve({ data: [] as any[] }),
            cIds.length > 0
                ? supabase
                      .from('couriers')
                      .select('id, name, user:users!couriers_user_id_fkey(first_name, last_name)')
                      .in('id', cIds)
                : Promise.resolve({ data: [] as any[] }),
            userIds.length > 0
                ? supabase.from('users').select('id, first_name, last_name').in('id', userIds)
                : Promise.resolve({ data: [] as any[] }),
        ]);

        const mMap = new Map<string, any>((merchantsRes.data || []).map((m: any) => [m.id, m]));
        const cMap = new Map<string, any>((couriersRes.data || []).map((c: any) => [c.id, c]));
        const uMap = new Map<string, any>((usersRes.data || []).map((u: any) => [u.id, u]));

        let enriched = rawRows.map((r) => {
            const m = r.merchant_id ? mMap.get(String(r.merchant_id)) : null;
            const c = r.courier_id ? cMap.get(String(r.courier_id)) : null;
            const u = r.user_id ? uMap.get(String(r.user_id)) : null;
            const cu = c?.user as { first_name?: string; last_name?: string } | undefined;
            const courierName =
                String(c?.name || '').trim() ||
                `${cu?.first_name || ''} ${cu?.last_name || ''}`.trim() ||
                `${u?.first_name || ''} ${u?.last_name || ''}`.trim() ||
                String(r.account_name || 'Courier');
            const storeName = String(m?.name || r.account_name || 'Merchant');
            const zone = m ? [m.city, m.state].filter(Boolean).join(', ') : '';
            const reference = String(r.payout_reference || '').trim();
            return {
                ...r,
                type: kind,
                status: classifyDisbursement(r),
                withdrawal_status: r.status,
                amount: num(r.amount),
                total_amount: num(r.amount),
                reference: reference || null,
                merchant_name: m?.name || null,
                store_name: kind === 'store' ? storeName : null,
                courier_name: kind === 'courier' ? courierName : null,
                recipient_name: kind === 'store' ? storeName : courierName,
                zone: zone || null,
                module: m?.type ? merchantTypeLabel(m.type) : kind === 'courier' ? 'Delivery' : '—',
                id: r.id,
                bank_name: r.bank_name,
                account_number: r.account_number,
                account_name: r.account_name,
                created_at: r.created_at,
            };
        });

        enriched = enriched.filter((r) =>
            disbursementStatusMatches(r.status as DisbursementClass, filters.status),
        );

        const search = String(filters.search || '').trim().toLowerCase();
        if (search) {
            enriched = enriched.filter((r) =>
                [
                    r.id,
                    r.reference,
                    r.recipient_name,
                    r.store_name,
                    r.courier_name,
                    r.bank_name,
                    r.account_number,
                    r.account_name,
                    r.zone,
                    r.status,
                ].some((v) => String(v || '').toLowerCase().includes(search)),
            );
        }

        const summary = summarizeDisbursements(enriched);
        const numbered = enriched.map((r, i) => ({ ...r, sl: i + 1 }));
        const paged = paginateArray(numbered, page, limit);
        return {
            success: true as const,
            data: paged.items,
            summary,
            pagination: paged.pagination,
        };
    }

    async getStoreDisbursements(filters: PaginationFilters) {
        return this.queryDisbursementsByType('store', {
            ...filters,
            from: filters.from || filters.dateFrom,
            to: filters.to || filters.dateTo,
        });
    }

    async getCourierDisbursements(filters: PaginationFilters) {
        return this.queryDisbursementsByType('courier', {
            ...filters,
            from: filters.from || filters.dateFrom,
            to: filters.to || filters.dateTo,
        });
    }

    async getDisbursementById(id: string) {
        const cleanId = String(id || '').trim();
        if (!cleanId) {
            return { success: false, statusCode: 400, message: 'Payout id is required', data: null };
        }

        const storeRes = await supabase.from('withdrawal_requests').select('*').eq('id', cleanId).maybeSingle();
        if (storeRes.error && String(storeRes.error.code) === '22P02') {
            return { success: false, statusCode: 400, message: 'Payout id is not valid', data: null };
        }

        let row = (storeRes.data || null) as Record<string, unknown> | null;
        let kind: 'store' | 'courier' = 'store';
        if (!row) {
            if (storeRes.error) {
                return { success: false, statusCode: 500, message: storeRes.error.message, data: null };
            }
            const courierRes = await supabase
                .from('courier_withdrawal_requests')
                .select('*')
                .eq('id', cleanId)
                .maybeSingle();
            if (courierRes.error) {
                return { success: false, statusCode: 500, message: courierRes.error.message, data: null };
            }
            row = (courierRes.data || null) as Record<string, unknown> | null;
            kind = 'courier';
        }
        if (!row) {
            return { success: false, statusCode: 404, message: 'Payout not found', data: null };
        }

        let recipientName = String(row.account_name || (kind === 'store' ? 'Merchant' : 'Courier'));
        const recipientId =
            kind === 'store' ? String(row.merchant_id || '') || null : String(row.courier_id || '') || null;
        let zone: string | null = null;

        if (kind === 'store' && row.merchant_id) {
            const mRes = await supabase
                .from('merchants')
                .select('id, name, city, state')
                .eq('id', String(row.merchant_id))
                .maybeSingle();
            if (mRes.data) {
                recipientName = String(mRes.data.name || recipientName);
                zone = [mRes.data.city, mRes.data.state].filter(Boolean).join(', ') || null;
            }
        } else if (row.courier_id || row.user_id) {
            if (row.courier_id) {
                const cRes = await supabase
                    .from('couriers')
                    .select('id, name, user:users!couriers_user_id_fkey(first_name, last_name)')
                    .eq('id', String(row.courier_id))
                    .maybeSingle();
                const c = cRes.data as { name?: string; user?: { first_name?: string; last_name?: string } } | null;
                const cu = c?.user;
                const named =
                    String(c?.name || '').trim() || `${cu?.first_name || ''} ${cu?.last_name || ''}`.trim();
                if (named) recipientName = named;
            }
            if (recipientName === 'Courier' && row.user_id) {
                const uRes = await supabase
                    .from('users')
                    .select('first_name, last_name')
                    .eq('id', String(row.user_id))
                    .maybeSingle();
                const named = `${uRes.data?.first_name || ''} ${uRes.data?.last_name || ''}`.trim();
                if (named) recipientName = named;
            }
        }

        let related: Record<string, unknown>[] = [];
        if (recipientId) {
            const history = await supabase
                .from(kind === 'store' ? 'withdrawal_requests' : 'courier_withdrawal_requests')
                .select('id, amount, status, payout_status, bank_name, account_number, account_name, created_at, paid_at')
                .eq(kind === 'store' ? 'merchant_id' : 'courier_id', recipientId)
                .order('created_at', { ascending: false })
                .limit(20);
            if (!history.error && history.data) related = history.data as Record<string, unknown>[];
        }

        const classified = classifyDisbursement(row);
        return {
            success: true,
            data: {
                id: row.id,
                type: kind,
                recipient_id: recipientId,
                recipient_name: recipientName,
                zone,
                amount: num(row.amount),
                status: classified,
                withdrawal_status: row.status,
                reference: String(row.payout_reference || '').trim() || null,
                notes: payoutNote(row, classified),
                payout_status: row.payout_status || null,
                bank_name: row.bank_name || null,
                account_number: row.account_number || null,
                account_name: row.account_name || null,
                paid_at: row.paid_at || null,
                created_at: row.created_at,
                updated_at: row.paid_at || row.payout_attempted_at || row.updated_at || null,
                related_withdrawals: related,
            },
        };
    }

    async getCourierEarnings(filters: ReportFilters = {}) {
        const { page, limit } = buildPagination(filters.page, filters.limit || 20);

        let query = supabase
            .from('courier_earnings')
            .select(`
                *,
                courier:couriers(
                    id,
                    name,
                    vehicle_type,
                    user:users!couriers_user_id_fkey(first_name, last_name, phone)
                )
            `)
            .order('created_at', { ascending: false })
            .limit(2000);

        query = applyDateRange(query, filters.from, filters.to);
        if (filters.courier_id && filters.courier_id !== 'all') {
            query = query.eq('courier_id', filters.courier_id);
        }

        const [{ data: earnings, error }, metaSetting] = await Promise.all([
            query,
            supabase.from('admin_settings').select('value').eq('key', 'courier_earning_metadata').maybeSingle(),
        ]);

        const metaMap = (metaSetting.data?.value && typeof metaSetting.data.value === 'object'
            ? metaSetting.data.value
            : {}) as Record<string, { method?: string; reference?: string; description?: string }>;

        if (!error && earnings) {
            let mapped = (earnings || []).map((row: Record<string, unknown>) => {
                const courier = row.courier as Record<string, unknown> | undefined;
                const user = courier?.user as Record<string, unknown> | undefined;
                const courierName =
                    String(courier?.name || '').trim() ||
                    `${user?.first_name || ''} ${user?.last_name || ''}`.trim() ||
                    'Courier';
                const extra = metaMap[String(row.id || '')] || {};
                return {
                    ...row,
                    courier_id: String(row.courier_id || courier?.id || ''),
                    courier_name: courierName,
                    courier_phone: user?.phone ?? null,
                    vehicle_type: courier?.vehicle_type ?? null,
                    amount: num(row.amount),
                    method: row.method ?? row.payment_method ?? extra.method ?? (row.order_id ? 'Order Trip' : 'Admin Credit'),
                    reference: row.reference ?? extra.reference ?? (row.order_id ? `Order ${String(row.order_id).slice(0, 8)}` : null),
                    description: row.description ?? extra.description ?? null,
                };
            });

            if (filters.type && filters.type !== 'all') {
                const t = filters.type.toLowerCase();
                mapped = mapped.filter((r: any) => String(r.method || '').toLowerCase().includes(t));
            }
            const q = String(filters.search || '').trim().toLowerCase();
            if (q) {
                mapped = mapped.filter((r: any) =>
                    [r.courier_name, r.courier_phone, r.method, r.reference, r.description]
                        .some((v) => String(v || '').toLowerCase().includes(q)),
                );
            }

            const totalAmount = round2(mapped.reduce((s, r) => s + num((r as any).amount), 0));
            const uniqueCouriers = new Set(mapped.map((r: any) => r.courier_id).filter(Boolean)).size;
            const paged = paginateArray(mapped, page, limit);
            return {
                success: true,
                data: paged.items,
                summary: {
                    totalCount: mapped.length,
                    totalAmount,
                    uniqueCouriers,
                },
                pagination: paged.pagination,
            };
        }

        let txQuery = supabase
            .from('transactions')
            .select('*')
            .or('source_type.eq.courier,type.eq.courier')
            .order('created_at', { ascending: false })
            .limit(2000);
        txQuery = applyDateRange(txQuery, filters.from, filters.to);

        const txResult = await txQuery;
        if (!txResult.error && txResult.data) {
            let mapped = txResult.data.map((row: Record<string, unknown>) => ({
                ...row,
                courier_id: row.courier_id ? String(row.courier_id) : '',
                courier_name: row.source_name ?? row.collect_from ?? 'Courier',
                amount: num(row.amount),
                method: row.note ?? row.type ?? 'Admin Credit',
                reference: row.reference ?? row.description ?? null,
            }));
            if (filters.courier_id && filters.courier_id !== 'all') {
                mapped = mapped.filter((r: any) => r.courier_id === filters.courier_id);
            }
            const q = String(filters.search || '').trim().toLowerCase();
            if (q) {
                mapped = mapped.filter((r: any) =>
                    [r.courier_name, r.method, r.reference]
                        .some((v) => String(v || '').toLowerCase().includes(q)),
                );
            }
            const totalAmount = round2(mapped.reduce((s, r) => s + num((r as any).amount), 0));
            const paged = paginateArray(mapped, page, limit);
            return {
                success: true,
                data: paged.items,
                summary: {
                    totalCount: mapped.length,
                    totalAmount,
                    uniqueCouriers: new Set(mapped.map((r: any) => r.courier_id).filter(Boolean)).size,
                },
                pagination: paged.pagination,
            };
        }

        return emptyList('Courier earnings table not available yet', page, limit, {
            totalCount: 0,
            totalAmount: 0,
            uniqueCouriers: 0,
        });
    }

    async createCourierEarning(body: Record<string, unknown>) {
        const courierId = String(body.courier_id || body.courierId || '').trim();
        const amount = num(body.amount);
        if (!courierId) return { success: false, message: 'courier_id is required', data: null };
        if (!amount || amount <= 0) return { success: false, message: 'Enter a valid positive amount', data: null };

        const methodText = String(body.method || '').trim() || null;
        const refText = String(body.reference ?? body.ref ?? '').trim() || null;
        const descText = String(body.note ?? body.description ?? '').trim() || null;

        const payload: Record<string, unknown> = {
            courier_id: courierId,
            amount,
            method: methodText,
            reference: refText,
            description: descText,
        };
        for (const key of Object.keys(payload)) {
            if (payload[key] === null || payload[key] === undefined) delete payload[key];
        }

        const { data, error } = await supabase
            .from('courier_earnings')
            .insert([payload])
            .select('*')
            .maybeSingle();

        if (!error && data) {
            return { success: true, message: 'Courier earning recorded', data };
        }

        // If migration 202612040001 has not been applied yet, insert canonical columns and save metadata in admin_settings.
        if (error && (error.code === '42703' || error.code === 'PGRST204' || String(error.message || '').toLowerCase().includes('column'))) {
            const minimal = await supabase
                .from('courier_earnings')
                .insert([{ courier_id: courierId, amount }])
                .select('*')
                .maybeSingle();

            if (!minimal.error && minimal.data) {
                if (methodText || refText || descText) {
                    const existing = await supabase
                        .from('admin_settings')
                        .select('value')
                        .eq('key', 'courier_earning_metadata')
                        .maybeSingle();
                    const prev =
                        existing.data?.value && typeof existing.data.value === 'object'
                            ? (existing.data.value as Record<string, unknown>)
                            : {};
                    await supabase.from('admin_settings').upsert(
                        {
                            key: 'courier_earning_metadata',
                            value: {
                                ...prev,
                                [String(minimal.data.id)]: {
                                    method: methodText,
                                    reference: refText,
                                    description: descText,
                                },
                            },
                            updated_at: new Date().toISOString(),
                        },
                        { onConflict: 'key' },
                    );
                }
                return {
                    success: true,
                    message: 'Courier earning recorded',
                    data: {
                        ...minimal.data,
                        method: methodText,
                        reference: refText,
                        description: descText,
                    },
                };
            }
        }

        return this.createAccountTransaction({
            amount,
            type: 'courier',
            source_type: 'courier',
            courier_id: courierId,
            reference: refText,
            note: methodText || 'Courier earning',
            description: descText || refText || 'Courier earning',
        });
    }

    async getDayWiseReport(filtersOrFrom: ReportFilters | string = {}, maybeTo?: string) {
        const filters: ReportFilters =
            typeof filtersOrFrom === 'string'
                ? { from: filtersOrFrom, to: maybeTo }
                : filtersOrFrom || {};
        const { page, limit } = buildPagination(filters.page, filters.limit || 50);

        const merchantIds = await resolveReportMerchantIds(filters);
        if (merchantIds && merchantIds.length === 0) {
            return emptyList('No orders match these filters', page, limit, {
                totalDays: 0,
                totalOrders: 0,
                totalRevenue: 0,
                totalSubtotal: 0,
                totalDeliveryFees: 0,
                totalTax: 0,
                totalCommission: 0,
                totalNet: 0,
                avgOrderValue: 0,
            });
        }

        const statuses = resolveOrderStatuses(filters.status, ['delivered']);

        let query = supabase
            .from('orders')
            .select(
                `
                id, total_price, subtotal, delivery_fee, tax_amount, courier_earning,
                platform_commission, courier_id, status, payment_status, payment_method,
                fulfillment_type, created_at, merchant_id,
                merchant:merchants!orders_merchant_id_fkey(id, name, type, city, state)
            `,
            )
            .order('created_at', { ascending: false })
            .limit(5000);

        query = applyDateRange(query, filters.from, filters.to);
        if (merchantIds) query = query.in('merchant_id', merchantIds);
        if (statuses) query = query.in('status', statuses);
        if (filters.payment_status) query = query.eq('payment_status', filters.payment_status.toLowerCase());
        if (filters.payment_method) query = query.eq('payment_method', filters.payment_method.toLowerCase());
        if (filters.fulfillment_type) query = query.eq('fulfillment_type', filters.fulfillment_type.toLowerCase());

        let { data, error } = await query;
        if (error) {
            let plain = supabase
                .from('orders')
                .select('id, total_price, delivery_fee, status, payment_status, payment_method, created_at, merchant_id')
                .order('created_at', { ascending: false })
                .limit(5000);
            plain = applyDateRange(plain, filters.from, filters.to);
            if (merchantIds) plain = plain.in('merchant_id', merchantIds);
            if (statuses) plain = plain.in('status', statuses);
            const fb = await plain;
            if (fb.error) return { success: false, message: fb.error.message, data: null };
            data = fb.data as typeof data;
        }

        const rows = (data || []) as Record<string, unknown>[];
        const paymentMethodSet = new Set<string>();
        const moduleSet = new Set<string>();

        const dayMap: Record<
            string,
            {
                date: string;
                orders: number;
                revenue: number;
                subtotal: number;
                delivery_fees: number;
                tax: number;
                courier_earnings: number;
                commission: number;
                gross: number;
                fee: number;
                net: number;
                modules: Set<string>;
                module: string;
            }
        > = {};

        for (const row of rows) {
            const day = lagosDateKey(row.created_at as string) || 'unknown';
            const m = row.merchant as { type?: string } | null;
            const moduleLabel = merchantTypeLabel(m?.type);
            if (moduleLabel !== '—') moduleSet.add(moduleLabel);
            if (row.payment_method) paymentMethodSet.add(String(row.payment_method));

            if (!dayMap[day]) {
                dayMap[day] = {
                    date: day,
                    orders: 0,
                    revenue: 0,
                    subtotal: 0,
                    delivery_fees: 0,
                    tax: 0,
                    courier_earnings: 0,
                    commission: 0,
                    gross: 0,
                    fee: 0,
                    net: 0,
                    modules: new Set<string>(),
                    module: '—',
                };
            }
            const revenue = orderTotal(row);
            const sub = num(row.subtotal) || Math.max(0, revenue - orderDeliveryFee(row) - orderTax(row));
            const fee = orderDeliveryFee(row);
            const tax = orderTax(row);
            const courierEarn = num(row.courier_earning);
            const commission =
                row.platform_commission != null
                    ? num(row.platform_commission)
                    : !row.courier_id && fee === 0
                      ? 0
                      : Math.max(0, fee - courierEarn);

            const entry = dayMap[day];
            entry.orders += 1;
            entry.revenue += revenue;
            entry.subtotal += sub;
            entry.delivery_fees += fee;
            entry.tax += tax;
            entry.courier_earnings += courierEarn;
            entry.commission += commission;
            entry.gross += revenue;
            entry.fee += fee;
            entry.net += revenue - fee;
            if (moduleLabel !== '—') entry.modules.add(moduleLabel);
        }

        const daysList = Object.values(dayMap)
            .map((d) => {
                const modArr = Array.from(d.modules);
                const moduleStr =
                    modArr.length === 0
                        ? '—'
                        : modArr.length === 1
                          ? modArr[0]
                          : `Mixed (${modArr.join(', ')})`;
                return {
                    date: d.date,
                    orders: d.orders,
                    revenue: round2(d.revenue),
                    subtotal: round2(d.subtotal),
                    delivery_fees: round2(d.delivery_fees),
                    tax: round2(d.tax),
                    courier_earnings: round2(d.courier_earnings),
                    commission: round2(d.commission),
                    gross: round2(d.gross),
                    fee: round2(d.fee),
                    net: round2(d.net),
                    module: moduleStr,
                };
            })
            .sort((a, b) => b.date.localeCompare(a.date));

        const totalOrders = daysList.reduce((s, d) => s + d.orders, 0);
        const totalRevenue = round2(daysList.reduce((s, d) => s + d.revenue, 0));
        const totalSubtotal = round2(daysList.reduce((s, d) => s + d.subtotal, 0));
        const totalDeliveryFees = round2(daysList.reduce((s, d) => s + d.delivery_fees, 0));
        const totalTax = round2(daysList.reduce((s, d) => s + d.tax, 0));
        const totalCommission = round2(daysList.reduce((s, d) => s + d.commission, 0));
        const totalNet = round2(daysList.reduce((s, d) => s + d.net, 0));

        const paged = paginateArray(daysList, page, limit);
        return {
            success: true,
            data: paged.items,
            summary: {
                totalDays: daysList.length,
                totalOrders,
                totalRevenue,
                totalSubtotal,
                totalDeliveryFees,
                totalTax,
                totalCommission,
                totalNet,
                avgOrderValue: totalOrders > 0 ? round2(totalRevenue / totalOrders) : 0,
            },
            facets: {
                paymentMethods: Array.from(paymentMethodSet).sort(),
                modules: Array.from(moduleSet).sort(),
            },
            pagination: paged.pagination,
        };
    }

    async getItemWiseReport(filtersOrFrom: ReportFilters | string = {}, maybeTo?: string) {
        const filters: ReportFilters =
            typeof filtersOrFrom === 'string'
                ? { from: filtersOrFrom, to: maybeTo }
                : filtersOrFrom || {};
        const { page, limit } = buildPagination(filters.page, filters.limit || 25);

        const merchantIds = await resolveReportMerchantIds(filters);
        if (merchantIds && merchantIds.length === 0) {
            return emptyList('No items match these filters', page, limit, {
                uniqueItems: 0,
                totalQuantity: 0,
                totalRevenue: 0,
                totalOrders: 0,
            });
        }

        // Default to delivered orders so cancelled/abandoned items are never counted as sold.
        const statuses = resolveOrderStatuses(filters.status, ['delivered']);

        let ordersQuery = supabase
            .from('orders')
            .select('id, status, payment_method, payment_status, fulfillment_type, merchant_id, created_at')
            .limit(5000);
        ordersQuery = applyDateRange(ordersQuery, filters.from, filters.to);
        if (merchantIds) ordersQuery = ordersQuery.in('merchant_id', merchantIds);
        if (statuses) ordersQuery = ordersQuery.in('status', statuses);
        if (filters.payment_status) ordersQuery = ordersQuery.eq('payment_status', filters.payment_status.toLowerCase());
        if (filters.payment_method) ordersQuery = ordersQuery.eq('payment_method', filters.payment_method.toLowerCase());
        if (filters.fulfillment_type) ordersQuery = ordersQuery.eq('fulfillment_type', filters.fulfillment_type.toLowerCase());

        const { data: matchingOrders, error: ordersErr } = await ordersQuery;
        if (ordersErr) return { success: false, message: ordersErr.message, data: null };

        const orderIds = (matchingOrders || []).map((o: { id: string }) => o.id).filter(Boolean);
        if (orderIds.length === 0) {
            return emptyList('No sold items match these filters', page, limit, {
                uniqueItems: 0,
                totalQuantity: 0,
                totalRevenue: 0,
                totalOrders: 0,
            });
        }

        const { data: itemRows, error: itemsErr } = await supabase
            .from('order_items')
            .select(`
                order_id, product_id, quantity, price, created_at,
                product:products(
                    id, name, price, stock_quantity, image_url, category_id, merchant_id,
                    merchant:merchants(id, name, type, city, state)
                )
            `)
            .in('order_id', orderIds)
            .limit(5000);

        let rawItems = (itemRows || []) as Record<string, unknown>[];
        if (itemsErr) {
            const fb = await supabase
                .from('order_items')
                .select(`
                    order_id, product_id, quantity, price, created_at,
                    product:products(id, name, price, merchant_id)
                `)
                .in('order_id', orderIds)
                .limit(5000);
            if (fb.error) return { success: false, message: fb.error.message, data: null };
            rawItems = (fb.data || []) as Record<string, unknown>[];
        }

        const categoryIds = Array.from(
            new Set(
                rawItems
                    .map((it) => String((it.product as any)?.category_id || ''))
                    .filter(Boolean),
            ),
        );
        const categoryMap = new Map<string, string>();
        if (categoryIds.length > 0) {
            const { data: cats } = await supabase
                .from('categories')
                .select('id, name')
                .in('id', categoryIds);
            for (const c of cats || []) {
                categoryMap.set(c.id, c.name);
            }
        }

        const aggregated = this.aggregateItemRows(rawItems, categoryMap, filters);
        const facetsCategories = Array.from(categoryMap.entries())
            .map(([id, name]) => ({ id, name }))
            .sort((a, b) => a.name.localeCompare(b.name));

        const totalQuantity = aggregated.reduce((s, r) => s + r.total_quantity, 0);
        const totalRevenue = round2(aggregated.reduce((s, r) => s + r.total_sales, 0));
        const distinctOrders = new Set<string>();
        for (const r of aggregated) {
            for (const oid of r.order_ids) distinctOrders.add(oid);
        }

        const cleanRows = aggregated.map(({ order_ids: _ignored, ...rest }, idx) => ({
            ...rest,
            sl: idx + 1,
        }));

        const paged = paginateArray(cleanRows, page, limit);
        return {
            success: true,
            data: paged.items,
            summary: {
                uniqueItems: cleanRows.length,
                totalQuantity,
                totalRevenue,
                totalOrders: distinctOrders.size,
            },
            facets: {
                categories: facetsCategories,
            },
            pagination: paged.pagination,
        };
    }

    private aggregateItemRows(
        items: Record<string, unknown>[],
        categoryMap: Map<string, string>,
        filters: ReportFilters,
    ) {
        const search = String(filters.search || '').trim().toLowerCase();
        const catFilter = filters.category_id && filters.category_id !== 'all' ? filters.category_id : null;

        const itemMap: Record<
            string,
            {
                item_id: string;
                item_name: string;
                name: string;
                image_url: string | null;
                category_id: string | null;
                category_name: string;
                merchant_id: string | null;
                store: string;
                store_name: string;
                module: string;
                zone: string | null;
                total_quantity: number;
                sell_count: number;
                sellCount: number;
                orders_count: number;
                total_sales: number;
                total_sold: number;
                totalSold: number;
                price: number;
                stock: string;
                stock_quantity: number | null;
                order_ids: Set<string>;
            }
        > = {};

        for (const item of items) {
            const product = item.product as Record<string, unknown> | null | undefined;
            const merchant = product?.merchant as
                | { id?: string; name?: string; type?: string; city?: string; state?: string }
                | null
                | undefined;

            const categoryId = product?.category_id ? String(product.category_id) : null;
            if (catFilter && categoryId !== catFilter) continue;

            const key = String(item.product_id || product?.id || 'unknown');
            const name = String(product?.name || '—');
            const storeName = String(merchant?.name || '—');
            const categoryName = categoryId ? categoryMap.get(categoryId) || 'Uncategorized' : 'Uncategorized';

            if (
                search &&
                ![name, storeName, categoryName].some((v) => v.toLowerCase().includes(search))
            ) {
                continue;
            }

            const unitPrice = num(item.price ?? product?.price);
            const qty = num(item.quantity) || 0;
            const lineSales = unitPrice * qty;
            const module = merchantTypeLabel(merchant?.type);
            const zone = merchant ? [merchant.city, merchant.state].filter(Boolean).join(', ') || null : null;
            const stockQty =
                product?.stock_quantity !== undefined && product?.stock_quantity !== null
                    ? num(product.stock_quantity)
                    : null;

            if (!itemMap[key]) {
                itemMap[key] = {
                    item_id: key,
                    item_name: name,
                    name,
                    image_url: product?.image_url ? String(product.image_url) : null,
                    category_id: categoryId,
                    category_name: categoryName,
                    merchant_id: merchant?.id ? String(merchant.id) : product?.merchant_id ? String(product.merchant_id) : null,
                    store: storeName,
                    store_name: storeName,
                    module,
                    zone,
                    total_quantity: 0,
                    sell_count: 0,
                    sellCount: 0,
                    orders_count: 0,
                    total_sales: 0,
                    total_sold: 0,
                    totalSold: 0,
                    price: unitPrice,
                    stock: stockQty !== null ? String(stockQty) : 'N/A',
                    stock_quantity: stockQty,
                    order_ids: new Set<string>(),
                };
            }
            itemMap[key].total_quantity += qty;
            itemMap[key].sell_count += qty;
            itemMap[key].sellCount += qty;
            itemMap[key].total_sales = round2(itemMap[key].total_sales + lineSales);
            itemMap[key].total_sold = itemMap[key].total_sales;
            itemMap[key].totalSold = itemMap[key].total_sales;
            if (item.order_id) itemMap[key].order_ids.add(String(item.order_id));
            itemMap[key].orders_count = itemMap[key].order_ids.size;
            if (unitPrice > 0) itemMap[key].price = unitPrice;
        }

        return Object.values(itemMap).sort((a, b) => b.total_sales - a.total_sales);
    }

    async getStoreWiseReport(filtersOrFrom: ReportFilters | string = {}, maybeTo?: string) {
        const filters: ReportFilters =
            typeof filtersOrFrom === 'string'
                ? { from: filtersOrFrom, to: maybeTo }
                : filtersOrFrom || {};
        const { page, limit } = buildPagination(filters.page, filters.limit || 25);

        const merchantIds = await resolveReportMerchantIds(filters);
        if (merchantIds && merchantIds.length === 0) {
            return emptyList('No stores match these filters', page, limit, {
                totalStores: 0,
                totalOrders: 0,
                totalRevenue: 0,
                totalDeliveryFees: 0,
                totalTax: 0,
                avgOrderValue: 0,
            });
        }

        const statuses = resolveOrderStatuses(filters.status, ['delivered']);

        let query = supabase
            .from('orders')
            .select(`
                id, total_price, subtotal, delivery_fee, tax_amount, status,
                payment_status, payment_method, fulfillment_type, created_at, merchant_id,
                merchant:merchants!orders_merchant_id_fkey(id, name, type, city, state, logo_url, phone)
            `)
            .order('created_at', { ascending: false })
            .limit(5000);

        query = applyDateRange(query, filters.from, filters.to);
        if (merchantIds) query = query.in('merchant_id', merchantIds);
        if (statuses) query = query.in('status', statuses);
        if (filters.payment_status) query = query.eq('payment_status', filters.payment_status.toLowerCase());
        if (filters.payment_method) query = query.eq('payment_method', filters.payment_method.toLowerCase());
        if (filters.fulfillment_type) query = query.eq('fulfillment_type', filters.fulfillment_type.toLowerCase());

        let { data, error } = await query;
        if (error) {
            let plain = supabase
                .from('orders')
                .select('id, total_price, delivery_fee, status, created_at, merchant_id')
                .order('created_at', { ascending: false })
                .limit(5000);
            plain = applyDateRange(plain, filters.from, filters.to);
            if (merchantIds) plain = plain.in('merchant_id', merchantIds);
            if (statuses) plain = plain.in('status', statuses);
            const fb = await plain;
            if (fb.error) return { success: false, message: fb.error.message, data: null };
            data = fb.data as typeof data;
        }

        const storeMap: Record<
            string,
            {
                store_id: string;
                store: string;
                store_name: string;
                module: string;
                zone: string | null;
                logo_url: string | null;
                phone: string | null;
                total_orders: number;
                totalOrders: number;
                total_revenue: number;
                totalAmount: number;
                subtotal: number;
                delivery_fees: number;
                tax_amount: number;
                avg_order_value: number;
                last_order_at: string | null;
            }
        > = {};

        for (const order of data || []) {
            const row = order as Record<string, unknown>;
            const m = row.merchant as {
                id?: string;
                name?: string;
                type?: string;
                city?: string;
                state?: string;
                logo_url?: string;
                phone?: string;
            } | null;
            const key = String(m?.id || row.merchant_id || 'unknown');
            const name = m?.name || '—';
            const zone = m ? [m.city, m.state].filter(Boolean).join(', ') || null : null;
            const mod = merchantTypeLabel(m?.type);

            if (!storeMap[key]) {
                storeMap[key] = {
                    store_id: key,
                    store: name,
                    store_name: name,
                    module: mod,
                    zone,
                    logo_url: m?.logo_url ?? null,
                    phone: m?.phone ?? null,
                    total_orders: 0,
                    totalOrders: 0,
                    total_revenue: 0,
                    totalAmount: 0,
                    subtotal: 0,
                    delivery_fees: 0,
                    tax_amount: 0,
                    avg_order_value: 0,
                    last_order_at: null,
                };
            }
            const entry = storeMap[key];
            const amt = orderTotal(row);
            const fee = orderDeliveryFee(row);
            const tax = orderTax(row);
            const sub = num(row.subtotal) || Math.max(0, amt - fee - tax);
            entry.total_orders += 1;
            entry.totalOrders += 1;
            entry.total_revenue = round2(entry.total_revenue + amt);
            entry.totalAmount = entry.total_revenue;
            entry.subtotal = round2(entry.subtotal + sub);
            entry.delivery_fees = round2(entry.delivery_fees + fee);
            entry.tax_amount = round2(entry.tax_amount + tax);
            entry.avg_order_value = round2(entry.total_revenue / entry.total_orders);
            const created = row.created_at ? String(row.created_at) : null;
            if (created && (!entry.last_order_at || created > entry.last_order_at)) {
                entry.last_order_at = created;
            }
        }

        let rows = Object.values(storeMap).sort((a, b) => b.total_revenue - a.total_revenue);
        const search = String(filters.search || '').trim().toLowerCase();
        if (search) {
            rows = rows.filter((r) =>
                [r.store_name, r.zone, r.module, r.phone].some((v) => String(v || '').toLowerCase().includes(search)),
            );
        }

        const totalOrders = rows.reduce((s, r) => s + r.total_orders, 0);
        const totalRevenue = round2(rows.reduce((s, r) => s + r.total_revenue, 0));
        const totalDeliveryFees = round2(rows.reduce((s, r) => s + r.delivery_fees, 0));
        const totalTax = round2(rows.reduce((s, r) => s + r.tax_amount, 0));

        const numbered = rows.map((r, i) => ({ ...r, sl: i + 1 }));
        const paged = paginateArray(numbered, page, limit);
        return {
            success: true,
            data: paged.items,
            summary: {
                totalStores: rows.length,
                totalOrders,
                totalRevenue,
                totalDeliveryFees,
                totalTax,
                avgOrderValue: totalOrders > 0 ? round2(totalRevenue / totalOrders) : 0,
            },
            pagination: paged.pagination,
        };
    }

    async getDisbursementReport(filters: ReportFilters = {}) {
        const { page, limit } = buildPagination(filters.page, filters.limit || 25);
        const rawType = String(filters.type || '').trim().toLowerCase();
        const kindFilter: 'store' | 'courier' | null =
            rawType === 'store' || rawType === 'merchant'
                ? 'store'
                : rawType === 'courier' || rawType === 'dm' || rawType === 'deliveryman'
                  ? 'courier'
                  : null;

        const storeScoped =
            reportScopeSet(filters.zone) ||
            reportScopeSet(filters.city) ||
            reportScopeSet(filters.state) ||
            reportScopeSet(filters.module) ||
            reportScopeSet(filters.merchant_id);
        const courierScoped = reportScopeSet(filters.courier_id);
        const wantStore = kindFilter === 'store' || (!kindFilter && (!courierScoped || storeScoped));
        const wantCourier = kindFilter === 'courier' || (!kindFilter && (!storeScoped || courierScoped));

        if (wantStore && !wantCourier) return this.queryDisbursementsByType('store', filters);
        if (wantCourier && !wantStore) return this.queryDisbursementsByType('courier', filters);

        const wide = { ...filters, page: 1, limit: 2000 };
        const [store, courier] = await Promise.all([
            this.queryDisbursementsByType('store', wide),
            this.queryDisbursementsByType('courier', wide),
        ]);
        if (!store.success) return store;
        if (!courier.success) return courier;

        const rows = [...(store.data as any[]), ...(courier.data as any[])].sort((a, b) =>
            String(b.created_at || '').localeCompare(String(a.created_at || '')),
        );
        const summary = summarizeDisbursements(rows);
        const numbered = rows.map((r, i) => ({ ...r, sl: i + 1 }));
        const paged = paginateArray(numbered, page, limit);
        return {
            success: true,
            data: paged.items,
            summary,
            pagination: paged.pagination,
        };
    }

    // ── B1 report endpoints ──────────────────────────────────────────────

    async getOrderReport(filtersOrFrom: ReportFilters | string = {}, maybeTo?: string) {
        const filters: ReportFilters =
            typeof filtersOrFrom === 'string'
                ? { from: filtersOrFrom, to: maybeTo }
                : filtersOrFrom || {};
        const { page, limit } = buildPagination(filters.page, filters.limit || 25);

        try {
            const merchantIds = await resolveReportMerchantIds(filters);
            if (merchantIds && merchantIds.length === 0) {
                return emptyList('No orders match these filters', page, limit, {
                    totalOrders: 0,
                    deliveredOrders: 0,
                    cancelledOrders: 0,
                    pendingOrders: 0,
                    grossVolume: 0,
                    deliveredVolume: 0,
                    totalDeliveryFees: 0,
                    totalTax: 0,
                });
            }

            const statuses = resolveOrderStatuses(filters.status, null);

            let query = supabase
                .from('orders')
                .select(`
                    id, order_number, status, total_price, subtotal, delivery_fee, tax_amount,
                    courier_earning, platform_commission, payment_status, payment_method,
                    fulfillment_type, created_at, merchant_id, consumer_id, courier_id,
                    merchant:merchants!orders_merchant_id_fkey(id, name, type, city, state),
                    consumer:users!orders_consumer_id_fkey(id, first_name, last_name, email, phone)
                `)
                .order('created_at', { ascending: false })
                .limit(5000);

            query = applyDateRange(query, filters.from, filters.to);
            if (merchantIds) query = query.in('merchant_id', merchantIds);
            if (statuses) query = query.in('status', statuses);
            if (filters.customer_id) query = query.eq('consumer_id', filters.customer_id);
            if (filters.courier_id) query = query.eq('courier_id', filters.courier_id);
            if (filters.payment_status) query = query.eq('payment_status', filters.payment_status.toLowerCase());
            if (filters.payment_method) query = query.eq('payment_method', filters.payment_method.toLowerCase());
            if (filters.fulfillment_type) query = query.eq('fulfillment_type', filters.fulfillment_type.toLowerCase());

            let { data, error } = await query;
            if (error) {
                let plain = supabase
                    .from('orders')
                    .select('id, order_number, status, total_price, delivery_fee, payment_status, payment_method, created_at, merchant_id, consumer_id')
                    .order('created_at', { ascending: false })
                    .limit(5000);
                plain = applyDateRange(plain, filters.from, filters.to);
                if (merchantIds) plain = plain.in('merchant_id', merchantIds);
                if (statuses) plain = plain.in('status', statuses);
                if (filters.customer_id) plain = plain.eq('consumer_id', filters.customer_id);
                const fb = await plain;
                if (fb.error) return { success: false, message: fb.error.message, data: null };
                data = fb.data as typeof data;
            }

            const customerFacetMap = new Map<string, string>();
            const paymentMethodSet = new Set<string>();
            const fulfillmentSet = new Set<string>();

            let mapped = (data || []).map((o: Record<string, unknown>) => {
                const m = o.merchant as { id?: string; name?: string; type?: string; city?: string; state?: string } | null;
                const c = o.consumer as { id?: string; first_name?: string; last_name?: string; email?: string; phone?: string } | null;
                const mName = m?.name || '—';
                const customerName =
                    c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() || c.email || 'Customer' : '—';
                const cId = c?.id || (o.consumer_id ? String(o.consumer_id) : '');
                if (cId && customerName !== '—') customerFacetMap.set(cId, customerName);
                if (o.payment_method) paymentMethodSet.add(String(o.payment_method));
                if (o.fulfillment_type) fulfillmentSet.add(String(o.fulfillment_type));

                const total = orderTotal(o);
                const fee = orderDeliveryFee(o);
                const tax = orderTax(o);
                const subtotal = num(o.subtotal) || Math.max(0, total - fee - tax);

                return {
                    id: String(o.id),
                    order_number: String(o.order_number ?? o.id),
                    orderId: String(o.order_number ?? o.id),
                    merchant_id: m?.id || (o.merchant_id ? String(o.merchant_id) : null),
                    merchant: mName,
                    store: mName,
                    module: merchantTypeLabel(m?.type),
                    zone: m ? [m.city, m.state].filter(Boolean).join(', ') || null : null,
                    customer_id: cId || null,
                    customer: customerName,
                    customer_phone: c?.phone ?? null,
                    customer_email: c?.email ?? null,
                    status: orderStatus(o),
                    subtotal: round2(subtotal),
                    delivery_fee: round2(fee),
                    tax: round2(tax),
                    total: round2(total),
                    orderAmount: round2(total),
                    payment_status: String(o.payment_status ?? '—'),
                    paymentStatus: String(o.payment_status ?? '—'),
                    payment_method: o.payment_method ? String(o.payment_method) : '—',
                    fulfillment_type: o.fulfillment_type ? String(o.fulfillment_type) : '—',
                    created_at: o.created_at,
                };
            });

            const search = String(filters.search || '').trim().toLowerCase();
            if (search) {
                mapped = mapped.filter((r) =>
                    [r.order_number, r.merchant, r.customer, r.customer_phone, r.customer_email, r.zone]
                        .some((v) => String(v || '').toLowerCase().includes(search)),
                );
            }

            let deliveredOrders = 0;
            let cancelledOrders = 0;
            let pendingOrders = 0;
            let grossVolume = 0;
            let deliveredVolume = 0;
            let totalDeliveryFees = 0;
            let totalTax = 0;

            for (const r of mapped) {
                const st = r.status.toLowerCase();
                grossVolume += r.total;
                totalDeliveryFees += r.delivery_fee;
                totalTax += r.tax;
                if (st === 'delivered') {
                    deliveredOrders += 1;
                    deliveredVolume += r.total;
                } else if (st === 'cancelled' || st === 'canceled') {
                    cancelledOrders += 1;
                } else {
                    pendingOrders += 1;
                }
            }

            const numbered = mapped.map((r, i) => ({ ...r, sl: i + 1 }));
            const paged = paginateArray(numbered, page, limit);
            return {
                success: true,
                data: paged.items,
                summary: {
                    totalOrders: mapped.length,
                    deliveredOrders,
                    cancelledOrders,
                    pendingOrders,
                    grossVolume: round2(grossVolume),
                    deliveredVolume: round2(deliveredVolume),
                    totalDeliveryFees: round2(totalDeliveryFees),
                    totalTax: round2(totalTax),
                },
                facets: {
                    customers: Array.from(customerFacetMap.entries())
                        .map(([id, name]) => ({ id, name }))
                        .sort((a, b) => a.name.localeCompare(b.name)),
                    paymentMethods: Array.from(paymentMethodSet).sort(),
                    fulfillmentTypes: Array.from(fulfillmentSet).sort(),
                },
                pagination: paged.pagination,
            };
        } catch (e: any) {
            return { success: false, message: e?.message || 'Failed to build order report', data: null };
        }
    }

    async getExpenseReport(filtersOrFrom: ReportFilters | string = {}, maybeTo?: string) {
        const filters: ReportFilters =
            typeof filtersOrFrom === 'string'
                ? { from: filtersOrFrom, to: maybeTo }
                : filtersOrFrom || {};
        const { page, limit } = buildPagination(filters.page, filters.limit || 25);

        try {
            let query = supabase
                .from('transactions')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(2000);

            query = applyDateRange(query, filters.from, filters.to);
            if (filters.status && filters.status !== 'all') {
                query = query.eq('status', filters.status.toLowerCase());
            }

            const { data, error } = await query;
            if (error) {
                return emptyList('Transactions table not available for expense report', page, limit, {
                    totalCount: 0,
                    totalAmount: 0,
                });
            }

            const expenseLike = (row: Record<string, unknown>) => {
                const hay = [
                    row.type,
                    row.category,
                    row.transaction_type,
                    row.source_type,
                    row.note,
                    row.description,
                ]
                    .map((v) => String(v || '').toLowerCase())
                    .join(' ');
                return (
                    hay.includes('expense') ||
                    hay.includes('debit') ||
                    hay.includes('discount') ||
                    hay.includes('refund') ||
                    hay.includes('coupon')
                );
            };

            let filtered = (data || []).filter((r) => expenseLike(r as Record<string, unknown>)) as Record<string, unknown>[];

            if (filters.type && filters.type !== 'all') {
                const t = filters.type.toLowerCase();
                filtered = filtered.filter((r) =>
                    [r.type, r.category, r.transaction_type, r.source_type]
                        .some((v) => String(v || '').toLowerCase().includes(t)),
                );
            }

            const search = String(filters.search || '').trim().toLowerCase();
            if (search) {
                filtered = filtered.filter((r) =>
                    [r.id, r.reference, r.order_id, r.order_number, r.type, r.note, r.description, r.source_name]
                        .some((v) => String(v || '').toLowerCase().includes(search)),
                );
            }

            if (filtered.length === 0) {
                return emptyList(
                    'No debit / expense transactions match these filters. This report reads debit-style ledger entries from the transactions table.',
                    page,
                    limit,
                    { totalCount: 0, totalAmount: 0 },
                );
            }

            const rows = filtered.map((r, i) => ({
                sl: i + 1,
                id: String(r.id ?? ''),
                orderId: String(r.order_id ?? r.order_number ?? r.reference ?? r.id ?? '—'),
                reference: r.reference ?? null,
                source: String(r.source_name ?? r.collect_from ?? 'Platform'),
                type: String(r.type ?? r.category ?? r.transaction_type ?? 'debit'),
                note: String(r.note ?? r.description ?? '—'),
                status: String(r.status ?? 'completed'),
                amount: round2(num(r.amount)),
                created_at: r.created_at,
            }));

            const totalAmount = round2(rows.reduce((s, r) => s + r.amount, 0));
            const paged = paginateArray(rows, page, limit);
            return {
                success: true,
                data: paged.items,
                summary: { totalCount: rows.length, totalAmount },
                pagination: paged.pagination,
                message: 'Showing ledger debits, refunds, and discount-style transactions.',
            };
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build expense report', page, limit, {
                totalCount: 0,
                totalAmount: 0,
            });
        }
    }

    async getVendorWiseTaxesReport(filtersOrFrom: ReportFilters | string = {}, maybeTo?: string) {
        const filters: ReportFilters =
            typeof filtersOrFrom === 'string'
                ? { from: filtersOrFrom, to: maybeTo }
                : filtersOrFrom || {};
        return this.groupTaxesByMerchant({ ...filters, parcelOnly: false });
    }

    async getParcelWiseTaxesReport(filtersOrFrom: ReportFilters | string = {}, maybeTo?: string) {
        const filters: ReportFilters =
            typeof filtersOrFrom === 'string'
                ? { from: filtersOrFrom, to: maybeTo }
                : filtersOrFrom || {};
        return this.groupTaxesByMerchant({ ...filters, parcelOnly: true });
    }

    private async groupTaxesByMerchant(opts: ReportFilters & { parcelOnly: boolean; rentalOnly?: boolean }) {
        const { page, limit } = buildPagination(opts.page, opts.limit || 25);

        try {
            const merchantIds = await resolveReportMerchantIds({
                ...opts,
                module: opts.parcelOnly ? 'parcel' : opts.module,
            });
            if (merchantIds && merchantIds.length === 0) {
                return emptyList(
                    opts.parcelOnly ? 'No parcel orders match these filters.' : 'No orders match these filters.',
                    page,
                    limit,
                    {
                        totalVendors: 0,
                        totalOrders: 0,
                        totalOrderValue: 0,
                        totalTax: 0,
                        taxConfigured: false,
                    },
                );
            }

            const statuses = resolveOrderStatuses(opts.status, ['delivered']);

            let query = supabase
                .from('orders')
                .select(`
                    id, merchant_id, total_price, subtotal, delivery_fee, tax_amount,
                    status, payment_status, payment_method, created_at,
                    merchant:merchants!orders_merchant_id_fkey(id, name, type, city, state)
                `)
                .order('created_at', { ascending: false })
                .limit(5000);

            query = applyDateRange(query, opts.from, opts.to);
            if (merchantIds) query = query.in('merchant_id', merchantIds);
            if (statuses) query = query.in('status', statuses);
            if (opts.payment_status) query = query.eq('payment_status', opts.payment_status.toLowerCase());
            if (opts.payment_method) query = query.eq('payment_method', opts.payment_method.toLowerCase());

            let { data, error } = await query;
            if (error) {
                let plain = supabase
                    .from('orders')
                    .select('id, merchant_id, total_price, status, created_at')
                    .limit(5000);
                plain = applyDateRange(plain, opts.from, opts.to);
                if (merchantIds) plain = plain.in('merchant_id', merchantIds);
                if (statuses) plain = plain.in('status', statuses);
                const fb = await plain;
                if (fb.error) {
                    return emptyList(fb.error.message || 'Orders table not available for tax report', page, limit);
                }
                data = fb.data as typeof data;
            }

            const rows = (data || []) as Record<string, unknown>[];
            const filtered = rows.filter((o) => {
                const m = o.merchant as { type?: string } | null;
                const mType = String(m?.type || '').toLowerCase();
                const oType = String(o.type || o.module || '').toLowerCase();
                if (opts.parcelOnly) return mType.includes('parcel') || oType.includes('parcel');
                if (opts.rentalOnly) {
                    return (
                        mType.includes('rental') ||
                        oType.includes('rental') ||
                        mType === 'services' ||
                        mType.includes('automotive')
                    );
                }
                return true;
            });

            if (filtered.length === 0) {
                return emptyList(
                    opts.parcelOnly
                        ? 'No parcel orders found for these filters.'
                        : 'No vendor orders found for these filters.',
                    page,
                    limit,
                    {
                        totalVendors: 0,
                        totalOrders: 0,
                        totalOrderValue: 0,
                        totalTax: 0,
                        taxConfigured: false,
                    },
                );
            }

            const map: Record<
                string,
                {
                    merchant_id: string;
                    vendor: string;
                    module: string;
                    zone: string | null;
                    tax_amount: number;
                    total_amount: number;
                    taxable_subtotal: number;
                    orders: number;
                }
            > = {};

            let anyTax = false;
            for (const o of filtered) {
                const m = o.merchant as { id?: string; name?: string; type?: string; city?: string; state?: string } | null;
                const key = String(m?.id || o.merchant_id || 'unknown');
                const name = m?.name || '—';
                if (!map[key]) {
                    map[key] = {
                        merchant_id: key,
                        vendor: name,
                        module: merchantTypeLabel(m?.type),
                        zone: m ? [m.city, m.state].filter(Boolean).join(', ') || null : null,
                        tax_amount: 0,
                        total_amount: 0,
                        taxable_subtotal: 0,
                        orders: 0,
                    };
                }
                const tax = orderTax(o);
                if (tax > 0) anyTax = true;
                const tot = orderTotal(o);
                const fee = orderDeliveryFee(o);
                const sub = num(o.subtotal) || Math.max(0, tot - fee - tax);
                map[key].tax_amount = round2(map[key].tax_amount + tax);
                map[key].total_amount = round2(map[key].total_amount + tot);
                map[key].taxable_subtotal = round2(map[key].taxable_subtotal + sub);
                map[key].orders += 1;
            }

            let list = Object.values(map).sort((a, b) => b.total_amount - a.total_amount);
            const search = String(opts.search || '').trim().toLowerCase();
            if (search) {
                list = list.filter((r) =>
                    [r.vendor, r.zone, r.module].some((v) => String(v || '').toLowerCase().includes(search)),
                );
            }

            const result = list.map((r, i) => ({
                sl: i + 1,
                vendor: r.vendor,
                parcel: r.vendor,
                provider: r.vendor,
                merchant_id: r.merchant_id,
                module: r.module,
                zone: r.zone,
                taxAmount: r.tax_amount,
                tax_amount: r.tax_amount,
                total_amount: r.total_amount,
                totalAmount: r.total_amount,
                taxable_subtotal: r.taxable_subtotal,
                orders: r.orders,
                effective_tax_rate: r.total_amount > 0 ? round2((r.tax_amount / r.total_amount) * 100) : 0,
            }));

            const totalOrders = result.reduce((s, r) => s + r.orders, 0);
            const totalOrderValue = round2(result.reduce((s, r) => s + r.total_amount, 0));
            const totalTax = round2(result.reduce((s, r) => s + r.tax_amount, 0));
            const paged = paginateArray(result, page, limit);

            return {
                success: true,
                data: paged.items,
                summary: {
                    totalVendors: result.length,
                    totalOrders,
                    totalOrderValue,
                    totalTax,
                    taxConfigured: anyTax,
                },
                pagination: paged.pagination,
                ...(!anyTax
                    ? {
                          message:
                              'Orders currently carry ₦0.00 in recorded order-level tax (`orders.tax_amount` is null/0). Totals still reflect full order value.',
                      }
                    : {}),
            };
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build tax report', page, limit);
        }
    }

    private normalizeRentalQuery(
        queryOrFrom?: RentalReportQuery | string,
        dateTo?: string,
    ): RentalReportQuery {
        if (!queryOrFrom || typeof queryOrFrom === 'string') {
            return { from: queryOrFrom, to: dateTo };
        }
        return queryOrFrom;
    }

    async getRentalTransactionReport(queryOrFrom?: RentalReportQuery | string, dateTo?: string) {
        try {
            return await fetchRentalTransactionReport(this.normalizeRentalQuery(queryOrFrom, dateTo));
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build rental transaction report');
        }
    }

    async getRentalVehicleReport(query?: RentalReportQuery) {
        try {
            return await fetchRentalVehicleReport(query || {});
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build vehicle report');
        }
    }

    async getRentalProviderWiseReport(queryOrFrom?: RentalReportQuery | string, dateTo?: string) {
        try {
            return await fetchRentalProviderWiseReport(this.normalizeRentalQuery(queryOrFrom, dateTo));
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build provider-wise report');
        }
    }

    async getRentalTripReport(queryOrFrom?: RentalReportQuery | string, dateTo?: string) {
        try {
            return await fetchRentalTripReport(this.normalizeRentalQuery(queryOrFrom, dateTo));
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build trip report');
        }
    }

    async getRentalProviderWiseTaxesReport(queryOrFrom?: RentalReportQuery | string, dateTo?: string) {
        try {
            return await fetchRentalProviderWiseTaxesReport(this.normalizeRentalQuery(queryOrFrom, dateTo));
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build provider tax report');
        }
    }
}
