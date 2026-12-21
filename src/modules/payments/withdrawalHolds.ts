import { supabase } from '../../config/supabase';
import { spendableBalance, sumPendingWithdrawals, type WithdrawalSlotRow } from '../../common/utils/withdrawalHold';

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function listWithdrawalSlotRows(
    table: 'withdrawal_requests' | 'courier_withdrawal_requests',
    column: 'merchant_id' | 'courier_id',
    id: string,
): Promise<WithdrawalSlotRow[]> {
    const { data, error } = await supabase.from(table).select('amount, status, created_at').eq(column, id);
    if (error) throw new Error(error.message);
    return (data || []) as WithdrawalSlotRow[];
}

/** Pending debit adjustments that are not yet posted. Missing table counts as zero. */
export async function pendingDebitAdjustmentTotal(partyType: 'merchant' | 'courier', partyId: string): Promise<number> {
    const { data, error } = await supabase
        .from('balance_adjustments')
        .select('amount')
        .eq('party_type', partyType)
        .eq('party_id', partyId)
        .eq('direction', 'debit')
        .eq('status', 'pending');
    if (error) {
        const missing = /balance_adjustments|schema cache|does not exist/i.test(error.message || '');
        if (missing) return 0;
        throw new Error(error.message);
    }
    return round2((data || []).reduce((sum, row: { amount?: unknown }) => sum + (Number(row.amount) || 0), 0));
}

export async function spendableForParty(input: {
    table: 'withdrawal_requests' | 'courier_withdrawal_requests';
    column: 'merchant_id' | 'courier_id';
    id: string;
    partyType: 'merchant' | 'courier';
    storedBalance: number;
}): Promise<{ spendable: number; pendingWithdrawals: number; pendingDebitAdjustments: number; rows: WithdrawalSlotRow[] }> {
    const [rows, pendingDebitAdjustments] = await Promise.all([
        listWithdrawalSlotRows(input.table, input.column, input.id),
        pendingDebitAdjustmentTotal(input.partyType, input.id),
    ]);
    const pendingWithdrawals = sumPendingWithdrawals(rows);
    return {
        rows,
        pendingWithdrawals,
        pendingDebitAdjustments,
        spendable: spendableBalance(input.storedBalance, pendingWithdrawals, pendingDebitAdjustments),
    };
}
