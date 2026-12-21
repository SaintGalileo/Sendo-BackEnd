import { supabase } from '../../config/supabase';
import { lagosDateKey, startOfLagosDate } from '../../common/utils/lagosTime';
import { locationService } from '../orders/location.service';
import { type AuditActor, requireAuditReason, writeAuditLog } from './admin.audit';
import {
    computeOrderCommission,
    summarizeOrderCommissions,
} from './admin.commission.helpers';
import { merchantIdsForScope, normalizeScope } from './admin.scope';
import { applyLagosDateRange, paginateArray, resolveEffectiveMerchantIds } from './admin.reports.helpers';
import {
    isTestCourier,
    isTestFinanceOrder,
    isTestMerchant,
    TEST_COURIER_IDS,
    TEST_MERCHANT_IDS,
} from './admin.testAccounts';
const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v || 0);

function asObj<T extends object>(value: unknown): T | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as T;
}

function fullName(u?: { first_name?: string | null; last_name?: string | null } | null) {
    return `${u?.first_name || ''} ${u?.last_name || ''}`.trim();
}

function paginate(page = 1, limit = 20) {
    const p = Math.max(page, 1);
    const l = Math.min(Math.max(limit, 1), 500);
    return { page: p, limit: l, from: (p - 1) * l, to: (p - 1) * l + l - 1 };
}

type WithdrawRow = { amount: unknown; status: string; created_at?: string; updated_at?: string; paid_at?: string | null };

function summarizeWithdrawals(rows: WithdrawRow[]) {
    let withdrawn = 0;
    let pending = 0;
    let lastPayoutAt: string | null = null;
    for (const r of rows) {
        const s = String(r.status || '').toLowerCase();
        if (s === 'approved' || s === 'paid') {
            withdrawn += num(r.amount);
            const when = r.paid_at || r.updated_at || r.created_at || null;
            if (when && (!lastPayoutAt || when > lastPayoutAt)) lastPayoutAt = when;
        } else if (s === 'pending') {
            pending += num(r.amount);
        }
    }
    return { withdrawn: round2(withdrawn), pending: round2(pending), lastPayoutAt };
}

export class AdminFinanceService {
    /** Read-only merchant wallets: six metrics per merchant. */
    async getMerchantWallets(opts: {
        page?: number;
        limit?: number;
        search?: string;
        zone?: string;
        city?: string;
        state?: string;
        module?: string;
        nonzero?: boolean;
    }) {
        const { page, limit } = paginate(opts.page, opts.limit);
        const scopeIds = await merchantIdsForScope({
            zone: opts.zone,
            city: opts.city,
            state: opts.state,
            module: opts.module,
        });
        if (scopeIds && scopeIds.length === 0) {
            return {
                success: true,
                data: [],
                summary: { totalCount: 0, totalEarned: 0, totalAvailable: 0, totalPending: 0, totalWithdrawn: 0 },
                pagination: { page, limit, total: 0, totalPages: 0 },
            };
        }

        let query = supabase
            .from('merchants')
            .select('id, name, user_id, logo_url, city, state, type')
            .order('name', { ascending: true })
            .limit(2000);
        if (scopeIds) query = query.in('id', scopeIds);
        if (opts.search?.trim()) query = query.ilike('name', `%${opts.search.trim().replace(/[%,]/g, '')}%`);

        const { data: merchants, error } = await query;
        if (error) return { success: false, message: error.message, data: null };

        const allMerchants = merchants || [];
        const ids = allMerchants.map((m: any) => m.id);
        const userIds = allMerchants.map((m: any) => m.user_id).filter(Boolean);
        if (ids.length === 0) {
            return {
                success: true,
                data: [],
                summary: { totalCount: 0, totalEarned: 0, totalAvailable: 0, totalPending: 0, totalWithdrawn: 0 },
                pagination: { page, limit, total: 0, totalPages: 0 },
            };
        }

        const [earningsRes, withdrawalsRes, walletsRes] = await Promise.all([
            supabase.from('merchant_earnings').select('merchant_id, total_earnings, current_balance').in('merchant_id', ids),
            supabase.from('withdrawal_requests').select('merchant_id, amount, status, created_at, updated_at, paid_at').in('merchant_id', ids),
            userIds.length
                ? supabase.from('wallets').select('user_id, bank_name, account_number, account_name').in('user_id', userIds)
                : Promise.resolve({ data: [] as any[] }),
        ]);

        const earningsBy = new Map<string, any>((earningsRes.data || []).map((e: any) => [e.merchant_id, e]));
        const walletBy = new Map<string, any>((walletsRes.data || []).map((w: any) => [w.user_id, w]));
        const withdrawalsBy = new Map<string, WithdrawRow[]>();
        for (const w of (withdrawalsRes.data || []) as any[]) {
            const list = withdrawalsBy.get(w.merchant_id) || [];
            list.push(w);
            withdrawalsBy.set(w.merchant_id, list);
        }

        const debitHolds = new Map<string, number>();
        if (allMerchants.length) {
            const { data: debits } = await supabase
                .from('balance_adjustments')
                .select('party_id, amount')
                .eq('party_type', 'merchant')
                .eq('direction', 'debit')
                .eq('status', 'pending')
                .in('party_id', allMerchants.map((m: any) => m.id));
            for (const row of (debits || []) as { party_id: string; amount: unknown }[]) {
                debitHolds.set(row.party_id, round2((debitHolds.get(row.party_id) || 0) + num(row.amount)));
            }
        }

        const fullRows = allMerchants.map((m: any) => {
            const e = earningsBy.get(m.id);
            const w = walletBy.get(m.user_id);
            const sum = summarizeWithdrawals(withdrawalsBy.get(m.id) || []);
            return {
                id: m.id,
                name: m.name,
                logo_url: m.logo_url,
                location: [m.city, m.state].filter(Boolean).join(', '),
                module: m.type || null,
                is_test: isTestMerchant(m.id, m.name),
                virtual_account: w
                    ? { bank_name: w.bank_name, account_number: w.account_number, account_name: w.account_name }
                    : null,
                total_earned: round2(num(e?.total_earnings)),
                available_balance: round2(Math.max(0, num(e?.current_balance) - sum.pending - num(debitHolds.get(m.id)))),
                pending_withdrawals: sum.pending,
                total_withdrawn: sum.withdrawn,
                withdrawal_requests: (withdrawalsBy.get(m.id) || []).length,
                last_payout_at: sum.lastPayoutAt,
            };
        });

        const visible = opts.nonzero
            ? fullRows.filter((r) => r.available_balance !== 0 || r.pending_withdrawals !== 0)
            : fullRows;
        const liveRows = visible.filter((r) => !r.is_test);
        const summary = {
            totalCount: liveRows.length,
            totalEarned: round2(liveRows.reduce((s, r) => s + r.total_earned, 0)),
            totalAvailable: round2(liveRows.reduce((s, r) => s + r.available_balance, 0)),
            totalPending: round2(liveRows.reduce((s, r) => s + r.pending_withdrawals, 0)),
            totalWithdrawn: round2(liveRows.reduce((s, r) => s + r.total_withdrawn, 0)),
        };

        const paged = paginateArray(visible, page, limit);
        return {
            success: true,
            data: paged.items,
            summary,
            pagination: paged.pagination,
        };
    }

    /** Read-only courier wallets. Available balance subtracts approved, paid, and pending withdrawals. */
    async getCourierWallets(opts: { page?: number; limit?: number; search?: string; nonzero?: boolean }) {
        const { page, limit } = paginate(opts.page, opts.limit);

        const { data: couriers, error } = await supabase
            .from('couriers')
            .select('id, name, vehicle_type, status, user_id, user:users!couriers_user_id_fkey(first_name, last_name, phone)')
            .order('created_at', { ascending: false })
            .limit(2000);
        if (error) return { success: false, message: error.message, data: null };

        let list = (couriers || []) as any[];
        const q = opts.search?.trim().toLowerCase();
        if (q) {
            list = list.filter((c) => {
                const name = String(c.name || fullName(c.user)).toLowerCase();
                const phone = String(c.user?.phone || '').toLowerCase();
                return name.includes(q) || phone.includes(q);
            });
        }

        const ids = list.map((c) => c.id);
        const userIds = list.map((c) => c.user_id).filter(Boolean);
        if (ids.length === 0) {
            return {
                success: true,
                data: [],
                summary: { totalCount: 0, totalEarned: 0, totalAvailable: 0, totalPending: 0, totalWithdrawn: 0 },
                pagination: { page, limit, total: 0, totalPages: 0 },
            };
        }

        const [earningsRes, withdrawalsRes, walletsRes, debitRes] = await Promise.all([
            supabase.from('courier_earnings').select('courier_id, amount, method').in('courier_id', ids),
            supabase.from('courier_withdrawal_requests').select('courier_id, amount, status, created_at, updated_at, paid_at').in('courier_id', ids),
            userIds.length
                ? supabase.from('wallets').select('user_id, bank_name, account_number, account_name').in('user_id', userIds)
                : Promise.resolve({ data: [] as any[] }),
            supabase
                .from('balance_adjustments')
                .select('party_id, amount')
                .eq('party_type', 'courier')
                .eq('direction', 'debit')
                .eq('status', 'pending')
                .in('party_id', ids),
        ]);

        const debitHolds = new Map<string, number>();
        for (const row of (debitRes.data || []) as { party_id: string; amount: unknown }[]) {
            debitHolds.set(row.party_id, round2((debitHolds.get(row.party_id) || 0) + num(row.amount)));
        }
        const earnedBy = new Map<string, { total: number; trips: number }>();
        for (const e of (earningsRes.data || []) as any[]) {
            const cur = earnedBy.get(e.courier_id) || { total: 0, trips: 0 };
            cur.total += num(e.amount);
            if (e.method !== 'balance_adjustment') cur.trips += 1;
            earnedBy.set(e.courier_id, cur);
        }
        const walletBy = new Map<string, any>((walletsRes.data || []).map((w: any) => [w.user_id, w]));
        const withdrawalsBy = new Map<string, WithdrawRow[]>();
        for (const w of (withdrawalsRes.data || []) as any[]) {
            const l = withdrawalsBy.get(w.courier_id) || [];
            l.push(w);
            withdrawalsBy.set(w.courier_id, l);
        }

        const fullRows = list.map((c) => {
            const earned = earnedBy.get(c.id) || { total: 0, trips: 0 };
            const sum = summarizeWithdrawals(withdrawalsBy.get(c.id) || []);
            const w = walletBy.get(c.user_id);
            const name = String(c.name || '').trim() || fullName(c.user) || 'Courier';
            return {
                id: c.id,
                name,
                phone: c.user?.phone ?? null,
                vehicle_type: c.vehicle_type ?? null,
                is_test: isTestCourier(c.id, name),
                virtual_account: w
                    ? { bank_name: w.bank_name, account_number: w.account_number, account_name: w.account_name }
                    : null,
                total_earned: round2(earned.total),
                available_balance: round2(Math.max(0, earned.total - sum.withdrawn - sum.pending - num(debitHolds.get(c.id)))),
                pending_withdrawals: sum.pending,
                total_withdrawn: sum.withdrawn,
                trips_paid: earned.trips,
                last_payout_at: sum.lastPayoutAt,
            };
        });

        const visible = opts.nonzero
            ? fullRows.filter((r) => r.available_balance !== 0 || r.pending_withdrawals !== 0)
            : fullRows;
        const liveRows = visible.filter((r) => !r.is_test);
        const summary = {
            totalCount: liveRows.length,
            totalEarned: round2(liveRows.reduce((s, r) => s + r.total_earned, 0)),
            totalAvailable: round2(liveRows.reduce((s, r) => s + r.available_balance, 0)),
            totalPending: round2(liveRows.reduce((s, r) => s + r.pending_withdrawals, 0)),
            totalWithdrawn: round2(liveRows.reduce((s, r) => s + r.total_withdrawn, 0)),
        };

        const paged = paginateArray(visible, page, limit);
        return {
            success: true,
            data: paged.items,
            summary,
            pagination: paged.pagination,
        };
    }

    /**
     * Total Available Funds: Sendo's commission wallet plus balances held for merchants,
     * couriers, and customers. Test accounts are excluded from aggregates.
     */
    async getFundsOverview() {
        const calcCourierEarning = (fee: number) => locationService.calculateCourierEarning(fee);

        const [
            merchantBal,
            courierEarn,
            customerWallets,
            storeW,
            courierW,
            platformLedger,
            allTimeOrders,
        ] = await Promise.all([
            supabase.from('merchant_earnings').select('merchant_id, current_balance, total_earnings'),
            supabase.from('courier_earnings').select('courier_id, amount'),
            supabase.from('wallets').select('balance'),
            supabase.from('withdrawal_requests').select('merchant_id, amount, status'),
            supabase.from('courier_withdrawal_requests').select('courier_id, amount, status'),
            supabase.from('financial_ledger').select('amount, direction').eq('party_type', 'platform'),
            supabase
                .from('orders')
                .select(
                    'total_price, subtotal, merchant_subtotal, delivery_fee, courier_earning, platform_commission, courier_id, merchant_id',
                )
                .eq('status', 'delivered')
                .limit(10000),
        ]);

        const liveMerchantEarnings = ((merchantBal.data || []) as any[]).filter(
            (r) => !isTestMerchant(r.merchant_id),
        );
        const liveCourierEarnings = ((courierEarn.data || []) as any[]).filter(
            (r) => !isTestCourier(r.courier_id),
        );
        const liveStoreW = ((storeW.data || []) as any[]).filter((r) => !isTestMerchant(r.merchant_id));
        const liveCourierW = ((courierW.data || []) as any[]).filter((r) => !isTestCourier(r.courier_id));
        const liveOrders = ((allTimeOrders.data || []) as any[]).filter(
            (o) =>
                !isTestFinanceOrder({
                    merchantId: o.merchant_id,
                    courierId: o.courier_id,
                }),
        );

        const sum = (rows: any[] | null | undefined, key: string) =>
            round2((rows || []).reduce((s, r) => s + num(r[key]), 0));
        const pendingOf = (rows: any[] | null | undefined) =>
            round2(
                (rows || [])
                    .filter((r) => String(r.status).toLowerCase() === 'pending')
                    .reduce((s, r) => s + num(r.amount), 0),
            );
        const approvedOf = (rows: any[] | null | undefined) =>
            round2(
                (rows || [])
                    .filter((r) => ['approved', 'paid'].includes(String(r.status).toLowerCase()))
                    .reduce((s, r) => s + num(r.amount), 0),
            );

        const merchantBalances = sum(liveMerchantEarnings, 'current_balance');
        const courierEarnedAll = sum(liveCourierEarnings, 'amount');
        const paidOutCouriers = approvedOf(liveCourierW);
        const courierBalances = round2(Math.max(0, courierEarnedAll - paidOutCouriers));
        const customerWalletBalances = sum(customerWallets.data, 'balance');
        const pendingMerchantWithdrawals = pendingOf(liveStoreW);
        const pendingCourierWithdrawals = pendingOf(liveCourierW);
        const paidOutMerchants = approvedOf(liveStoreW);
        const partyBalancesHeld = round2(merchantBalances + courierBalances + customerWalletBalances);

        const ledgerRows = platformLedger.data || [];
        const ledgerCredits = round2(
            ledgerRows
                .filter((r: any) => String(r.direction).toLowerCase() === 'credit')
                .reduce((s: number, r: any) => s + num(r.amount), 0),
        );
        const ledgerDebits = round2(
            ledgerRows
                .filter((r: any) => String(r.direction).toLowerCase() === 'debit')
                .reduce((s: number, r: any) => s + num(r.amount), 0),
        );

        const allTimeSummary = summarizeOrderCommissions(liveOrders, calcCourierEarning);
        const walletBalance = round2(Math.max(0, allTimeSummary.totalCommission - ledgerDebits));

        const sendoWallet = {
            balance: walletBalance,
            vendorCommission: allTimeSummary.vendorCommission,
            courierCommission: allTimeSummary.courierCommission,
            totalCommission: allTimeSummary.totalCommission,
            ledgerCredits,
            ledgerDebits,
            grossOrderVolume: allTimeSummary.grossSales,
            totalDeliveryFees: allTimeSummary.totalDeliveryFees,
            totalVendorPayoutsEarned: allTimeSummary.totalVendorPayouts,
            totalCourierPayoutsEarned: allTimeSummary.totalCourierPayouts,
            merchantBalances,
            courierBalances,
            customerWalletBalances,
            partyBalancesHeld,
            // Compatibility alias for older clients
            totalOwedToParties: partyBalancesHeld,
            pendingMerchantWithdrawals,
            pendingCourierWithdrawals,
            paidOutMerchants,
            paidOutCouriers,
            totalPlatformCustody: round2(walletBalance + partyBalancesHeld),
            period: allTimeSummary,
        };

        return {
            success: true,
            data: {
                ...sendoWallet,
                // Legacy snake_case fields still used by older clients
                merchant_balances: merchantBalances,
                courier_balances: courierBalances,
                customer_wallet_balances: customerWalletBalances,
                party_balances_held: partyBalancesHeld,
                total_owed: partyBalancesHeld,
                pending_merchant_withdrawals: pendingMerchantWithdrawals,
                pending_courier_withdrawals: pendingCourierWithdrawals,
                paid_out_merchants: paidOutMerchants,
                paid_out_couriers: paidOutCouriers,
                platform_commission_orders: allTimeSummary.totalCommission,
                platform_commission_ledger: ledgerCredits,
                excluded_test_accounts: {
                    merchant_ids: [...TEST_MERCHANT_IDS],
                    courier_ids: [...TEST_COURIER_IDS],
                },
                sendoWallet,
            },
        };
    }

    /**
     * Commission report: per-order vendor/courier commission breakdown (home-page format),
     * excluding test accounts from totals while still listing them with `is_test`.
     */
    async getCommissionReport(opts: {
        from?: string;
        to?: string;
        zone?: string;
        city?: string;
        state?: string;
        module?: string;
        merchant_id?: string;
        payment_method?: string;
    }) {
        const { city, state } = normalizeScope({ zone: opts.zone, city: opts.city, state: opts.state });
        const scopeIds = await merchantIdsForScope({ module: opts.module, city, state });
        const merchantIds = resolveEffectiveMerchantIds(scopeIds, opts.merchant_id);
        const calcCourierEarning = (fee: number) => locationService.calculateCourierEarning(fee);

        const empty = {
            totals: { orders: 0, delivery_fees: 0, courier_payouts: 0, commission: 0 },
            orders_without_courier: 0,
            excluded_test_orders: 0,
            by_day: [] as Array<{
                date: string;
                orders: number;
                delivery_fees: number;
                courier_payouts: number;
                commission: number;
            }>,
            orders: [] as any[],
            summary: summarizeOrderCommissions([], calcCourierEarning),
        };

        if (merchantIds && merchantIds.length === 0) {
            return { success: true, data: empty };
        }

        let query = supabase
            .from('orders')
            .select(
                `
                id, order_number, status, payment_status, payment_method, created_at,
                total_price, subtotal, merchant_subtotal, delivery_fee,
                courier_earning, platform_commission, courier_id, merchant_id,
                merchant:merchants!orders_merchant_id_fkey(id, name),
                courier:couriers!orders_courier_id_fkey(id, name)
            `,
            )
            .neq('status', 'cancelled')
            .order('created_at', { ascending: false })
            .limit(5000);
        query = applyLagosDateRange(query, opts.from, opts.to);
        if (merchantIds) query = query.in('merchant_id', merchantIds);
        if (opts.payment_method && opts.payment_method !== 'all') {
            query = query.eq('payment_method', opts.payment_method.toLowerCase());
        }

        const { data, error } = await query;
        if (error) return { success: false, message: error.message, data: null };

        const days = new Map<
            string,
            { date: string; orders: number; delivery_fees: number; courier_payouts: number; commission: number }
        >();
        let withoutCourier = 0;
        let excludedTestOrders = 0;
        const totals = { orders: 0, delivery_fees: 0, courier_payouts: 0, commission: 0 };
        const liveOrdersForSummary: any[] = [];

        const orders = ((data || []) as any[]).map((row) => {
            const m = asObj<{ id?: string; name?: string }>(row.merchant);
            const c = asObj<{ id?: string; name?: string }>(row.courier);
            const merchantId = m?.id || row.merchant_id || null;
            const courierId = c?.id || row.courier_id || null;
            const merchantName = m?.name || 'Store';
            const courierName = c?.name || null;
            const isTest = isTestFinanceOrder({
                merchantId,
                merchantName,
                courierId,
                courierName,
            });
            const breakdown = computeOrderCommission(row, calcCourierEarning);
            const status = String(row.status || 'pending');
            const isRealized = status.toLowerCase() === 'delivered';

            if (isTest) {
                excludedTestOrders += 1;
            } else if (isRealized) {
                liveOrdersForSummary.push(row);
                if (!courierId) {
                    withoutCourier += 1;
                } else {
                    const key = lagosDateKey(row.created_at) || 'unknown';
                    const day =
                        days.get(key) || {
                            date: key,
                            orders: 0,
                            delivery_fees: 0,
                            courier_payouts: 0,
                            commission: 0,
                        };
                    day.orders += 1;
                    day.delivery_fees += breakdown.deliveryFee;
                    day.courier_payouts += breakdown.courierPayout;
                    day.commission += breakdown.totalCommission;
                    days.set(key, day);
                    totals.orders += 1;
                    totals.delivery_fees += breakdown.deliveryFee;
                    totals.courier_payouts += breakdown.courierPayout;
                    totals.commission += breakdown.totalCommission;
                }
            }

            return {
                id: String(row.id),
                order_number: row.order_number ? String(row.order_number) : null,
                status,
                is_realized: isRealized,
                is_test: isTest,
                payment_status: row.payment_status ? String(row.payment_status) : null,
                payment_method: row.payment_method ? String(row.payment_method) : null,
                created_at: String(row.created_at || ''),
                merchant_id: merchantId,
                merchant_name: merchantName,
                courier_id: courierId,
                courier_name: courierName,
                total_amount: breakdown.totalAmount,
                subtotal: breakdown.subtotal,
                delivery_fee: breakdown.deliveryFee,
                vendor_payout: breakdown.vendorPayout,
                courier_payout: breakdown.courierPayout,
                vendor_commission: breakdown.vendorCommission,
                courier_commission: breakdown.courierCommission,
                total_commission: breakdown.totalCommission,
            };
        });

        const summary = summarizeOrderCommissions(
            liveOrdersForSummary.filter((o) => String(o.status || '').toLowerCase() === 'delivered'),
            calcCourierEarning,
        );

        return {
            success: true,
            data: {
                totals: {
                    orders: totals.orders,
                    delivery_fees: round2(totals.delivery_fees),
                    courier_payouts: round2(totals.courier_payouts),
                    commission: round2(totals.commission),
                },
                orders_without_courier: withoutCourier,
                excluded_test_orders: excludedTestOrders,
                by_day: Array.from(days.values())
                    .map((d) => ({
                        ...d,
                        delivery_fees: round2(d.delivery_fees),
                        courier_payouts: round2(d.courier_payouts),
                        commission: round2(d.commission),
                    }))
                    .sort((a, b) => (a.date < b.date ? 1 : -1)),
                orders,
                summary,
            },
        };
    }

    private async computeReconciliation(date: string) {
        const start = startOfLagosDate(date);
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
        const startIso = start.toISOString();
        const endIso = end.toISOString();

        const [orders, ledger] = await Promise.all([
            supabase
                .from('orders')
                .select('id, total_price, delivery_fee, courier_earning, courier_id')
                .eq('status', 'delivered')
                .gte('created_at', startIso)
                .lt('created_at', endIso),
            supabase
                .from('financial_ledger')
                .select('party_type, direction, amount, entry_type')
                .gte('created_at', startIso)
                .lt('created_at', endIso),
        ]);
        if (orders.error) throw new Error(orders.error.message);
        if (ledger.error) throw new Error(ledger.error.message);

        const orderRows = (orders.data || []) as any[];
        const grossOrderValue = round2(orderRows.reduce((s, o) => s + num(o.total_price), 0));
        const expectedCommission = round2(
            orderRows.filter((o) => o.courier_id).reduce((s, o) => s + Math.max(0, num(o.delivery_fee) - num(o.courier_earning)), 0),
        );

        const ledgerRows = (ledger.data || []) as any[];
        const total = (party: string, direction: string) =>
            round2(ledgerRows.filter((r) => r.party_type === party && r.direction === direction).reduce((s, r) => s + num(r.amount), 0));

        const merchantCredits = total('merchant', 'credit');
        const courierCredits = total('courier', 'credit');
        const platformCommission = total('platform', 'credit');
        const payoutsDebited = round2(total('merchant', 'debit') + total('courier', 'debit'));

        return {
            business_date: date,
            orders_count: orderRows.length,
            gross_order_value: grossOrderValue,
            merchant_credits: merchantCredits,
            courier_credits: courierCredits,
            platform_commission: platformCommission,
            payouts_debited: payoutsDebited,
            expected_commission: expectedCommission,
            commission_variance: round2(platformCommission - expectedCommission),
        };
    }

    async getReconciliation(date: string) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { success: false, message: 'date must be YYYY-MM-DD', data: null };
        try {
            const computed = await this.computeReconciliation(date);
            const { data: saved } = await supabase.from('daily_reconciliations').select('*').eq('business_date', date).maybeSingle();
            return { success: true, data: { computed, saved: saved || null } };
        } catch (e: any) {
            return { success: false, message: e?.message || 'Failed to compute reconciliation', data: null };
        }
    }

    /** Close a day. Records the figures as they stand and who signed them off; the audit log keeps the note. */
    async closeReconciliation(date: string, audit: { actor: AuditActor; reason: string }) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { success: false, message: 'date must be YYYY-MM-DD' };
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)' };
        const today = lagosDateKey(new Date());
        if (today && date >= today) return { success: false, message: 'Only completed days can be reconciled' };

        let computed;
        try {
            computed = await this.computeReconciliation(date);
        } catch (e: any) {
            return { success: false, message: e?.message || 'Failed to compute reconciliation' };
        }

        const { data: existing } = await supabase.from('daily_reconciliations').select('id, status').eq('business_date', date).maybeSingle();
        if (existing?.status === 'reconciled') return { success: false, message: 'This day is already reconciled' };

        const row = {
            business_date: date,
            orders_count: computed.orders_count,
            gross_order_value: computed.gross_order_value,
            merchant_credits: computed.merchant_credits,
            courier_credits: computed.courier_credits,
            platform_commission: computed.platform_commission,
            payouts_debited: computed.payouts_debited,
            status: 'reconciled',
            notes: reason,
            reconciled_by: audit.actor.id,
            reconciled_at: new Date().toISOString(),
        };
        const { data, error } = await supabase
            .from('daily_reconciliations')
            .upsert([row], { onConflict: 'business_date' })
            .select()
            .single();
        if (error) return { success: false, message: error.message };

        await writeAuditLog({
            action: 'update',
            entityType: 'daily_reconciliation',
            entityId: date,
            entityLabel: `Reconciled ${date}`,
            reason,
            after: { ...row, commission_variance: computed.commission_variance },
            actor: audit.actor,
        });
        return { success: true, message: `Reconciled ${date}`, data };
    }
}
