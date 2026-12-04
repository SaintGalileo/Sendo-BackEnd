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

    async getHistory(merchantId: string) {
        // We could also have a 'merchant_transactions' table for more detail
        // For now, return the current state
        return this.getOrCreateEarnings(merchantId);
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

