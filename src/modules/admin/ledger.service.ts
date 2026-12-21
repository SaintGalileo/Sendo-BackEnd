import { supabase } from '../../config/supabase';

export type LedgerEntryInput = {
    entryType: string;
    partyType: 'merchant' | 'courier' | 'platform';
    partyId?: string | null;
    direction: 'credit' | 'debit';
    amount: number;
    /** Unique per money movement. A repeat of the same reference is ignored, so retries never double-count. */
    reference: string;
    orderId?: string | null;
    withdrawalId?: string | null;
    description?: string | null;
    createdBy?: string | null;
};

/**
 * Append one row to the financial ledger. Never throws: the ledger is a record of what happened, and a
 * failure here must not undo or block the settlement or payout that already succeeded.
 */
export async function recordLedgerEntry(entry: LedgerEntryInput): Promise<boolean> {
    const amount = Math.round(Number(entry.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) return false;

    try {
        const { error } = await supabase.from('financial_ledger').insert([
            {
                entry_type: entry.entryType,
                party_type: entry.partyType,
                party_id: entry.partyId ?? null,
                direction: entry.direction,
                amount,
                order_id: entry.orderId ?? null,
                withdrawal_id: entry.withdrawalId ?? null,
                reference: entry.reference,
                description: entry.description ?? null,
                created_by: entry.createdBy ?? null,
            },
        ]);
        if (error) {
            // 23505 = this reference was already recorded; that is the idempotent, expected case.
            if (error.code !== '23505') console.warn('[ledger] insert failed:', error.message);
            return false;
        }
        return true;
    } catch (e: any) {
        console.warn('[ledger] insert threw:', e?.message || e);
        return false;
    }
}
