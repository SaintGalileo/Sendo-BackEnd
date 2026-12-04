import { supabase } from '../../config/supabase';
import { lagosDateKey, startOfLagosDate } from '../../common/utils/lagosTime';
import { type AuditActor, requireAuditReason, writeAuditLog } from './admin.audit';
import { merchantIdsForScope, normalizeScope } from './admin.scope';
import { applyLagosDateRange, paginateArray, resolveEffectiveMerchantIds } from './admin.reports.helpers';

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v || 0);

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
    /** Read-only vendor wallets: six metrics per merchant. */
    async getMerchantWallets(opts: {
        page?: number;
        limit?: number;
        search?: string;
        zone?: string;
        city?: string;
        state?: string;
        module?: string;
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
                virtual_account: w
                    ? { bank_name: w.bank_name, account_number: w.account_number, account_name: w.account_name }
                    : null,
                total_earned: round2(num(e?.total_earnings)),
                available_balance: round2(num(e?.current_balance)),
                pending_withdrawals: sum.pending,
                total_withdrawn: sum.withdrawn,
                withdrawal_requests: (withdrawalsBy.get(m.id) || []).length,
                last_payout_at: sum.lastPayoutAt,
            };
        });

        const summary = {
            totalCount: fullRows.length,
            totalEarned: round2(fullRows.reduce((s, r) => s + r.total_earned, 0)),
            totalAvailable: round2(fullRows.reduce((s, r) => s + r.available_balance, 0)),
            totalPending: round2(fullRows.reduce((s, r) => s + r.pending_withdrawals, 0)),
            totalWithdrawn: round2(fullRows.reduce((s, r) => s + r.total_withdrawn, 0)),
        };

        const paged = paginateArray(fullRows, page, limit);
        return {
            success: true,
            data: paged.items,
            summary,
            pagination: paged.pagination,
        };
    }

    /** Read-only rider wallets: six metrics per courier. Balance = earnings minus approved or paid withdrawals. */
    async getCourierWallets(opts: { page?: number; limit?: number; search?: string }) {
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

        const [earningsRes, withdrawalsRes, walletsRes] = await Promise.all([
            supabase.from('courier_earnings').select('courier_id, amount').in('courier_id', ids),
            supabase.from('courier_withdrawal_requests').select('courier_id, amount, status, created_at, updated_at, paid_at').in('courier_id', ids),
            userIds.length
                ? supabase.from('wallets').select('user_id, bank_name, account_number, account_name').in('user_id', userIds)
                : Promise.resolve({ data: [] as any[] }),
        ]);

        const earnedBy = new Map<string, { total: number; trips: number }>();
        for (const e of (earningsRes.data || []) as any[]) {
            const cur = earnedBy.get(e.courier_id) || { total: 0, trips: 0 };
            cur.total += num(e.amount);
            cur.trips += 1;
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
            return {
                id: c.id,
                name: String(c.name || '').trim() || fullName(c.user) || 'Courier',
                phone: c.user?.phone ?? null,
                vehicle_type: c.vehicle_type ?? null,
                virtual_account: w
                    ? { bank_name: w.bank_name, account_number: w.account_number, account_name: w.account_name }
                    : null,
                total_earned: round2(earned.total),
                available_balance: round2(Math.max(0, earned.total - sum.withdrawn)),
                pending_withdrawals: sum.pending,
                total_withdrawn: sum.withdrawn,
                trips_paid: earned.trips,
                last_payout_at: sum.lastPayoutAt,
            };
        });

        const summary = {
            totalCount: fullRows.length,
            totalEarned: round2(fullRows.reduce((s, r) => s + r.total_earned, 0)),
            totalAvailable: round2(fullRows.reduce((s, r) => s + r.available_balance, 0)),
            totalPending: round2(fullRows.reduce((s, r) => s + r.pending_withdrawals, 0)),
            totalWithdrawn: round2(fullRows.reduce((s, r) => s + r.total_withdrawn, 0)),
        };

        const paged = paginateArray(fullRows, page, limit);
        return {
            success: true,
            data: paged.items,
            summary,
            pagination: paged.pagination,
        };
    }

    /** Total Available Funds: what Sendo currently owes to each group, and what is waiting to be paid out. */
    async getFundsOverview() {
        const [merchantBal, courierEarn, courierPaid, customerWallets, storeW, courierW, ledgerCommission, orderCommission] =
            await Promise.all([
                supabase.from('merchant_earnings').select('current_balance, total_earnings'),
                supabase.from('courier_earnings').select('amount'),
                supabase.from('courier_withdrawal_requests').select('amount').in('status', ['approved', 'paid']),
                supabase.from('wallets').select('balance'),
                supabase.from('withdrawal_requests').select('amount, status'),
                supabase.from('courier_withdrawal_requests').select('amount, status'),
                supabase.from('financial_ledger').select('amount').eq('party_type', 'platform').eq('direction', 'credit'),
                supabase.from('orders').select('platform_commission').not('platform_commission', 'is', null),
            ]);

        const sum = (rows: any[] | null | undefined, key: string) => round2((rows || []).reduce((s, r) => s + num(r[key]), 0));
        const pendingOf = (rows: any[] | null | undefined) =>
            round2((rows || []).filter((r) => String(r.status).toLowerCase() === 'pending').reduce((s, r) => s + num(r.amount), 0));
        const approvedOf = (rows: any[] | null | undefined) =>
            round2(
                (rows || [])
                    .filter((r) => ['approved', 'paid'].includes(String(r.status).toLowerCase()))
                    .reduce((s, r) => s + num(r.amount), 0),
            );

        const merchantBalances = sum(merchantBal.data, 'current_balance');
        const courierBalances = round2(Math.max(0, sum(courierEarn.data, 'amount') - sum(courierPaid.data, 'amount')));
        const customerWalletBalances = sum(customerWallets.data, 'balance');

        return {
            success: true,
            data: {
                merchant_balances: merchantBalances,
                courier_balances: courierBalances,
                customer_wallet_balances: customerWalletBalances,
                total_owed: round2(merchantBalances + courierBalances + customerWalletBalances),
                pending_merchant_withdrawals: pendingOf(storeW.data),
                pending_courier_withdrawals: pendingOf(courierW.data),
                paid_out_merchants: approvedOf(storeW.data),
                paid_out_couriers: approvedOf(courierW.data),
                platform_commission_orders: sum(orderCommission.data, 'platform_commission'),
                platform_commission_ledger: sum(ledgerCommission.data, 'amount'),
            },
        };
    }

    /** Commission report: Sendo's share of delivery fees (fee minus courier payout) for delivered orders. */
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

        if (merchantIds && merchantIds.length === 0) {
            return {
                success: true,
                data: {
                    totals: { orders: 0, delivery_fees: 0, courier_payouts: 0, commission: 0 },
                    orders_without_courier: 0,
                    by_day: [],
                },
            };
        }

        let query = supabase
            .from('orders')
            .select('id, created_at, delivery_fee, courier_earning, courier_id, platform_commission, payment_method, status, merchant_id')
            .eq('status', 'delivered')
            .order('created_at', { ascending: true })
            .limit(5000);
        query = applyLagosDateRange(query, opts.from, opts.to);
        if (merchantIds) query = query.in('merchant_id', merchantIds);
        if (opts.payment_method && opts.payment_method !== 'all') {
            query = query.eq('payment_method', opts.payment_method.toLowerCase());
        }

        const { data, error } = await query;
        if (error) return { success: false, message: error.message, data: null };

        const days = new Map<string, { date: string; orders: number; delivery_fees: number; courier_payouts: number; commission: number }>();
        let withoutCourier = 0;
        const totals = { orders: 0, delivery_fees: 0, courier_payouts: 0, commission: 0 };

        for (const o of (data || []) as any[]) {
            if (!o.courier_id) {
                withoutCourier += 1;
                continue;
            }
            const fee = num(o.delivery_fee);
            const courier = num(o.courier_earning);
            const commission = o.platform_commission != null ? num(o.platform_commission) : Math.max(0, fee - courier);
            const key = lagosDateKey(o.created_at) || 'unknown';
            const day = days.get(key) || { date: key, orders: 0, delivery_fees: 0, courier_payouts: 0, commission: 0 };
            day.orders += 1;
            day.delivery_fees += fee;
            day.courier_payouts += courier;
            day.commission += commission;
            days.set(key, day);
            totals.orders += 1;
            totals.delivery_fees += fee;
            totals.courier_payouts += courier;
            totals.commission += commission;
        }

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
                by_day: Array.from(days.values())
                    .map((d) => ({
                        ...d,
                        delivery_fees: round2(d.delivery_fees),
                        courier_payouts: round2(d.courier_payouts),
                        commission: round2(d.commission),
                    }))
                    .sort((a, b) => (a.date < b.date ? 1 : -1)),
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
