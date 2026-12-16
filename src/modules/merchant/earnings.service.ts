import { supabase } from '../../config/supabase';
import { spendableForParty } from '../payments/withdrawalHolds';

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
        return this.getEarnings(merchantId);
    }

    async getEarnings(merchantId: string) {
        const earnings = await this.getOrCreateEarnings(merchantId);
        const stored = Number(earnings.current_balance || 0);
        const held = await spendableForParty({
            table: 'withdrawal_requests',
            column: 'merchant_id',
            id: merchantId,
            partyType: 'merchant',
            storedBalance: stored,
        });
        return {
            ...earnings,
            totalEarnings: Number(earnings.total_earnings || 0),
            total_earnings: Number(earnings.total_earnings || 0),
            storedBalance: stored,
            stored_balance: stored,
            currentBalance: held.spendable,
            current_balance: held.spendable,
            pendingWithdrawals: held.pendingWithdrawals,
            pending_withdrawals: held.pendingWithdrawals,
        };
    }
}

