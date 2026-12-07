import { supabase } from '../../config/supabase';

export class MerchantEarningsService {
    async getOrCreateEarnings(merchantId: string) {
        const { data, error } = await supabase
            .from('merchant_earnings')
            .select('*')
            .eq('merchant_id', merchantId)
            .single();

        if (error && error.code === 'PGRST116') { // Not found
            const { data: newEarnings, error: createError } = await supabase
                .from('merchant_earnings')
                .insert([{ merchant_id: merchantId, total_earnings: 0, current_balance: 0 }])
                .select()
                .single();

            if (createError) throw new Error(createError.message);
            return newEarnings;
        }

        if (error) throw new Error(error.message);
        return data;
    }

    async addEarning(merchantId: string, amount: number) {
        const earnings = await this.getOrCreateEarnings(merchantId);
        
        const newTotal = Number(earnings.total_earnings) + amount;
        const newBalance = Number(earnings.current_balance) + amount;

        const { data, error } = await supabase
            .from('merchant_earnings')
            .update({
                total_earnings: newTotal,
                current_balance: newBalance
            })
            .eq('id', earnings.id)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async debitBalance(merchantId: string, amount: number) {
        const debitAmount = Number(amount);
        if (!Number.isFinite(debitAmount) || debitAmount <= 0) {
            throw new Error('Invalid debit amount');
        }
        const earnings = await this.getOrCreateEarnings(merchantId);
        const current = Number(earnings.current_balance || 0);
        if (current < debitAmount) {
            throw new Error(
                `Insufficient merchant balance (available: ₦${current.toLocaleString()}, requested: ₦${debitAmount.toLocaleString()})`
            );
        }

        const newBalance = Number((current - debitAmount).toFixed(2));
        const { data, error } = await supabase
            .from('merchant_earnings')
            .update({ current_balance: newBalance })
            .eq('id', earnings.id)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    private getWatBoundaries() {
        // Africa/Lagos is UTC+1 year-round
        const WAT_OFFSET_MS = 60 * 60 * 1000;
        const nowWat = new Date(Date.now() + WAT_OFFSET_MS);

        const y = nowWat.getUTCFullYear();
        const m = nowWat.getUTCMonth();
        const d = nowWat.getUTCDate();
        const dayOfWeek = nowWat.getUTCDay(); // 0=Sun..6=Sat
        const diffToMonday = (dayOfWeek + 6) % 7;

        const todayStartMs = Date.UTC(y, m, d, 0, 0, 0, 0) - WAT_OFFSET_MS;
        const weekStartMs = Date.UTC(y, m, d - diffToMonday, 0, 0, 0, 0) - WAT_OFFSET_MS;
        const monthStartMs = Date.UTC(y, m, 1, 0, 0, 0, 0) - WAT_OFFSET_MS;

        return { todayStartMs, weekStartMs, monthStartMs };
    }

    async getHistory(merchantId: string, period?: string) {
        const earnings = await this.getEarnings(merchantId);
        const { todayStartMs, weekStartMs, monthStartMs } = this.getWatBoundaries();

        let entries: Array<{ amount: number; createdAtMs: number }> = [];

        const { data: ledgerRows, error: ledgerErr } = await supabase
            .from('merchant_earning_entries')
            .select('amount, created_at')
            .eq('merchant_id', merchantId);

        if (!ledgerErr && Array.isArray(ledgerRows) && ledgerRows.length > 0) {
            entries = ledgerRows.map((row: any) => ({
                amount: Number(row.amount || 0),
                createdAtMs: new Date(row.created_at).getTime(),
            }));
        } else {
            const { data: deliveredOrders } = await supabase
                .from('orders')
                .select('subtotal, total_price, delivery_fee, service_fee, settled_at, created_at')
                .eq('merchant_id', merchantId)
                .eq('status', 'delivered');

            if (Array.isArray(deliveredOrders)) {
                entries = deliveredOrders.map((o: any) => {
                    const subtotal = Number(o.subtotal || 0);
                    const amount =
                        subtotal > 0
                            ? subtotal
                            : Math.max(
                                  0,
                                  Number(o.total_price || 0) -
                                      Number(o.delivery_fee || 0) -
                                      Number(o.service_fee || 0),
                              );
                    const ts = new Date(o.settled_at || o.created_at).getTime();
                    return { amount, createdAtMs: ts };
                });
            }
        }

        let todayEarnings = 0;
        let todayOrders = 0;
        let weekEarnings = 0;
        let weekOrders = 0;
        let monthEarnings = 0;
        let monthOrders = 0;

        for (const item of entries) {
            if (!Number.isFinite(item.createdAtMs)) continue;
            if (item.createdAtMs >= monthStartMs) {
                monthEarnings += item.amount;
                monthOrders += 1;
            }
            if (item.createdAtMs >= weekStartMs) {
                weekEarnings += item.amount;
                weekOrders += 1;
            }
            if (item.createdAtMs >= todayStartMs) {
                todayEarnings += item.amount;
                todayOrders += 1;
            }
        }

        todayEarnings = Number(todayEarnings.toFixed(2));
        weekEarnings = Number(weekEarnings.toFixed(2));
        monthEarnings = Number(monthEarnings.toFixed(2));

        const normalizedPeriod = String(period || 'all').toLowerCase();
        const filteredEarnings =
            normalizedPeriod === 'today'
                ? todayEarnings
                : normalizedPeriod === 'week'
                  ? weekEarnings
                  : normalizedPeriod === 'month'
                    ? monthEarnings
                    : Number(earnings.total_earnings || 0);

        const filteredOrders =
            normalizedPeriod === 'today'
                ? todayOrders
                : normalizedPeriod === 'week'
                  ? weekOrders
                  : normalizedPeriod === 'month'
                    ? monthOrders
                    : entries.length;

        return {
            ...earnings,
            today_earnings: todayEarnings,
            todayEarnings,
            week_earnings: weekEarnings,
            weekEarnings,
            month_earnings: monthEarnings,
            monthEarnings,
            today_orders: todayOrders,
            todayOrders,
            week_orders: weekOrders,
            weekOrders,
            month_orders: monthOrders,
            monthOrders,
            all_orders: entries.length,
            allOrders: entries.length,
            filtered_earnings: filteredEarnings,
            filteredEarnings,
            filtered_orders: filteredOrders,
            filteredOrders,
        };
    }

    async getEarnings(merchantId: string) {
        let earnings = await this.getOrCreateEarnings(merchantId);

        // Self-heal if ledger entries exist but merchant_earnings row was never credited
        if (Number(earnings.total_earnings || 0) === 0) {
            const { data: entries } = await supabase
                .from('merchant_earning_entries')
                .select('amount')
                .eq('merchant_id', merchantId);

            if (entries && entries.length > 0) {
                const ledgerTotal = Number(
                    entries.reduce((sum: number, r: any) => sum + Number(r.amount || 0), 0).toFixed(2),
                );
                if (ledgerTotal > 0) {
                    const { data: withdrawals } = await supabase
                        .from('merchant_withdrawals')
                        .select('amount, status')
                        .eq('merchant_id', merchantId);

                    const withdrawn = (withdrawals || []).reduce((sum: number, w: any) => {
                        const st = String(w.status || '').toLowerCase();
                        if (st === 'rejected' || st === 'cancelled' || st === 'failed') return sum;
                        return sum + Number(w.amount || 0);
                    }, 0);

                    const nextBalance = Math.max(0, Number((ledgerTotal - withdrawn).toFixed(2)));
                    const { data: synced } = await supabase
                        .from('merchant_earnings')
                        .update({ total_earnings: ledgerTotal, current_balance: nextBalance })
                        .eq('id', earnings.id)
                        .select()
                        .single();
                    if (synced) earnings = synced;
                }
            }
        }

        return {
            totalEarnings: Number(earnings.total_earnings || 0),
            currentBalance: Number(earnings.current_balance || 0),
            total_earnings: Number(earnings.total_earnings || 0),
            current_balance: Number(earnings.current_balance || 0),
            ...earnings,
        };
    }
}

