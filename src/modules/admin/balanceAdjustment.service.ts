import { supabase } from '../../config/supabase';
import { type AuditActor, writeAuditLog } from './admin.audit';
import { cityAdminService } from './cityAdmin.service';
import { recordLedgerEntry } from './ledger.service';
import { MerchantEarningsService } from '../merchant/earnings.service';
import { pendingDebitAdjustmentTotal } from '../payments/withdrawalHolds';

const earningsService = new MerchantEarningsService();
const round2 = (n: number) => Math.round(n * 100) / 100;

type PartyType = 'merchant' | 'courier';
type Direction = 'credit' | 'debit';

type AdjustmentRow = {
    id: string;
    party_type: PartyType;
    party_id: string;
    direction: Direction;
    amount: number;
    reason: string;
    status: string;
    first_approved_by: string | null;
    first_approved_at?: string | null;
    second_approved_by: string | null;
    rejection_reason: string | null;
    created_at: string;
};

function fail(message: string, statusCode = 400) {
    return { success: false as const, message, statusCode };
}

async function approverNames(ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(Boolean))];
    const names = new Map<string, string>();
    if (!unique.length) return names;
    const { data } = await supabase.from('users').select('id, first_name, last_name, email').in('id', unique);
    for (const row of data || []) {
        const person = [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
        names.set(row.id, person || row.email || 'Admin');
    }
    return names;
}

async function partyLabel(partyType: PartyType, partyId: string): Promise<string> {
    if (partyType === 'merchant') {
        const { data } = await supabase.from('merchants').select('name').eq('id', partyId).maybeSingle();
        return data?.name || 'Merchant';
    }
    const { data } = await supabase.from('couriers').select('name').eq('id', partyId).maybeSingle();
    return data?.name || 'Courier';
}

async function storedBalance(partyType: PartyType, partyId: string): Promise<number> {
    if (partyType === 'merchant') {
        const row = await earningsService.getOrCreateEarnings(partyId);
        return Number(row.current_balance || 0);
    }
    const [{ data: earnRows, error: earnErr }, { data: paidRows, error: paidErr }] = await Promise.all([
        supabase.from('courier_earnings').select('amount').eq('courier_id', partyId),
        supabase.from('courier_withdrawal_requests').select('amount, status').eq('courier_id', partyId).in('status', ['approved', 'paid']),
    ]);
    if (earnErr) throw new Error(earnErr.message);
    if (paidErr) throw new Error(paidErr.message);
    const earned = (earnRows || []).reduce((s, r: { amount?: unknown }) => s + Number(r.amount || 0), 0);
    const withdrawn = (paidRows || []).reduce((s, r: { amount?: unknown }) => s + Number(r.amount || 0), 0);
    return round2(Math.max(0, earned - withdrawn));
}

async function pendingWithdrawalTotal(partyType: PartyType, partyId: string): Promise<number> {
    const table = partyType === 'merchant' ? 'withdrawal_requests' : 'courier_withdrawal_requests';
    const column = partyType === 'merchant' ? 'merchant_id' : 'courier_id';
    const { data, error } = await supabase.from(table).select('amount').eq(column, partyId).eq('status', 'pending');
    if (error) throw new Error(error.message);
    return round2((data || []).reduce((s, r: { amount?: unknown }) => s + Number(r.amount || 0), 0));
}

async function assertDebitFits(partyType: PartyType, partyId: string, amount: number, includeThisPending: boolean) {
    const [stored, pendingW, pendingD] = await Promise.all([
        storedBalance(partyType, partyId),
        pendingWithdrawalTotal(partyType, partyId),
        pendingDebitAdjustmentTotal(partyType, partyId),
    ]);
    const holds = pendingW + pendingD - (includeThisPending ? amount : 0);
    const room = round2(stored - holds);
    if (amount > room) {
        throw new Error(`Debit exceeds the spendable balance (available: ₦${Math.max(0, room).toLocaleString()}).`);
    }
    return stored;
}

async function applyMovement(row: AdjustmentRow, actorId: string): Promise<number> {
    const amount = Number(row.amount);
    const before = await assertDebitOrCredit(row);
    if (row.party_type === 'merchant') {
        if (row.direction === 'credit') await earningsService.addEarning(row.party_id, amount);
        else await earningsService.debitBalance(row.party_id, amount);
    } else {
        const signed = row.direction === 'debit' ? -amount : amount;
        const { error } = await supabase.from('courier_earnings').insert([{
            courier_id: row.party_id,
            amount: signed,
            method: 'balance_adjustment',
            reference: `adjustment:${row.id}`,
            description: row.reason,
        }]);
        if (error) throw new Error(error.message);
    }
    await recordLedgerEntry({
        entryType: 'balance_adjustment',
        partyType: row.party_type,
        partyId: row.party_id,
        direction: row.direction,
        amount,
        reference: `adjustment:${row.id}`,
        description: row.reason,
        createdBy: actorId,
    });
    return before;
}

async function assertDebitOrCredit(row: AdjustmentRow): Promise<number> {
    if (row.direction === 'debit') return assertDebitFits(row.party_type, row.party_id, Number(row.amount), true);
    return storedBalance(row.party_type, row.party_id);
}

async function reverseMovement(row: AdjustmentRow) {
    const amount = Number(row.amount);
    if (row.party_type === 'merchant') {
        const earnings = await earningsService.getOrCreateEarnings(row.party_id);
        const current = Number(earnings.current_balance || 0);
        const total = Number(earnings.total_earnings || 0);
        if (row.direction === 'credit') {
            await supabase.from('merchant_earnings').update({
                current_balance: round2(current - amount),
                total_earnings: round2(total - amount),
            }).eq('id', earnings.id);
        } else {
            await supabase.from('merchant_earnings').update({
                current_balance: round2(current + amount),
            }).eq('id', earnings.id);
        }
    } else {
        await supabase.from('courier_earnings').delete().eq('reference', `adjustment:${row.id}`);
    }
    await recordLedgerEntry({
        entryType: 'balance_adjustment_reversal',
        partyType: row.party_type,
        partyId: row.party_id,
        direction: row.direction === 'debit' ? 'credit' : 'debit',
        amount,
        reference: `adjustment:${row.id}:reversal`,
        description: 'Reversed because the audit log could not be written',
    });
}

async function unclaim(id: string) {
    await supabase.from('balance_adjustments').update({
        status: 'pending',
        second_approved_by: null,
        second_approved_at: null,
        updated_at: new Date().toISOString(),
    }).eq('id', id);
}

export class BalanceAdjustmentService {
    async list(status = 'pending') {
        const allowed = new Set(['pending', 'approved', 'rejected', 'all']);
        const filter = allowed.has(status) ? status : 'pending';
        let query = supabase.from('balance_adjustments').select('*').order('created_at', { ascending: false }).limit(200);
        if (filter !== 'all') query = query.eq('status', filter);
        const [{ data, error }, { data: pendingRows, error: pendingErr }] = await Promise.all([
            query,
            supabase.from('balance_adjustments').select('amount, direction').eq('status', 'pending'),
        ]);
        if (error) return fail(error.message, 500);
        if (pendingErr) return fail(pendingErr.message, 500);
        const rows = (data || []) as AdjustmentRow[];
        const names = await approverNames(rows.map((row) => row.first_approved_by || ''));
        const named = await Promise.all(rows.map(async (row) => ({
            ...row,
            party_name: await partyLabel(row.party_type, row.party_id),
            first_approver_name: row.first_approved_by ? names.get(row.first_approved_by) || 'Admin' : null,
        })));
        const pending = pendingRows || [];
        const sum = (direction?: Direction) => round2(pending
            .filter((row) => !direction || row.direction === direction)
            .reduce((total, row) => total + Number(row.amount || 0), 0));
        return {
            success: true as const,
            data: named,
            summary: {
                pendingCount: pending.length,
                pendingAmount: sum(),
                pendingDebits: sum('debit'),
                pendingCredits: sum('credit'),
            },
        };
    }

    async create(
        input: { partyType: PartyType; partyId: string; direction: Direction; amount: number; reason: string },
        audit: { actor: AuditActor; reason: string },
    ) {
        const amount = round2(Number(input.amount));
        if (!Number.isFinite(amount) || amount <= 0) return fail('Amount must be greater than zero.');
        if (input.partyType !== 'merchant' && input.partyType !== 'courier') return fail('Party must be a merchant or a courier.');
        if (input.direction !== 'credit' && input.direction !== 'debit') return fail('Direction must be credit or debit.');

        const kind = input.partyType === 'merchant' ? 'store' : 'courier';
        const rowShape = input.partyType === 'merchant' ? { merchant_id: input.partyId } : { courier_id: input.partyId };
        const signoff = await cityAdminService.checkWithdrawalSignoff(kind, rowShape, audit.actor.id, null);
        if (!signoff.ok) return fail(signoff.message, 403);

        if (input.direction === 'debit') {
            try {
                await assertDebitFits(input.partyType, input.partyId, amount, false);
            } catch (err: any) {
                return fail(err?.message || 'Debit exceeds the spendable balance.');
            }
        }

        const now = new Date().toISOString();
        const { data, error } = await supabase.from('balance_adjustments').insert([{
            party_type: input.partyType,
            party_id: input.partyId,
            direction: input.direction,
            amount,
            reason: audit.reason,
            status: 'pending',
            first_approved_by: audit.actor.id,
            first_approved_at: now,
        }]).select('*').single();
        if (error || !data) return fail(error?.message || 'Could not record the adjustment.', 500);

        const label = await partyLabel(input.partyType, input.partyId);
        const logged = await writeAuditLog({
            action: 'create',
            entityType: 'balance_adjustment',
            entityId: data.id,
            entityLabel: `${label} ${input.direction} ₦${amount.toLocaleString()}`,
            reason: audit.reason,
            after: { party_type: input.partyType, party_id: input.partyId, direction: input.direction, amount, status: 'pending' },
            actor: audit.actor,
        });
        if (!logged.success) {
            await supabase.from('balance_adjustments').delete().eq('id', data.id);
            return fail('The audit log could not be written, so the adjustment was not saved.');
        }
        return { success: true as const, message: 'Adjustment submitted. A second approver confirms it on Balance Adjustments before the balance changes.', data };
    }

    async approve(id: string, audit: { actor: AuditActor; reason: string }) {
        const { data: existing, error } = await supabase.from('balance_adjustments').select('*').eq('id', id).maybeSingle();
        if (error) return fail(error.message, 500);
        if (!existing) return fail('Adjustment not found.', 404);
        const row = existing as AdjustmentRow;
        if (row.status !== 'pending') return fail('This adjustment is no longer pending.');
        if (!row.first_approved_by) return fail('This adjustment has no first approver.');
        if (row.first_approved_by === audit.actor.id) {
            return fail('You recorded the first approval. A different approver must confirm it.', 403);
        }

        const kind = row.party_type === 'merchant' ? 'store' : 'courier';
        const rowShape = row.party_type === 'merchant' ? { merchant_id: row.party_id } : { courier_id: row.party_id };
        const signoff = await cityAdminService.checkWithdrawalSignoff(kind, rowShape, audit.actor.id, row.first_approved_by);
        if (!signoff.ok) return fail(signoff.message, 403);

        const now = new Date().toISOString();
        const claim = await supabase.from('balance_adjustments').update({
            status: 'approved',
            second_approved_by: audit.actor.id,
            second_approved_at: now,
            updated_at: now,
        }).eq('id', id).eq('status', 'pending').select('*').single();
        if (claim.error || !claim.data) return fail(claim.error?.message || 'This adjustment was just updated. Refresh and try again.');

        let before = 0;
        try {
            before = await applyMovement(claim.data as AdjustmentRow, audit.actor.id);
        } catch (err: any) {
            await unclaim(id);
            return fail(err?.message || 'The balance could not be updated.');
        }

        const after = await storedBalance(row.party_type, row.party_id);
        const label = await partyLabel(row.party_type, row.party_id);
        const logged = await writeAuditLog({
            action: 'update',
            entityType: 'balance_adjustment',
            entityId: id,
            entityLabel: `${label} ${row.direction} ₦${Number(row.amount).toLocaleString()}`,
            reason: audit.reason,
            before: { balance: before, status: 'pending' },
            after: { balance: after, status: 'approved', direction: row.direction, amount: Number(row.amount) },
            actor: audit.actor,
        });
        if (!logged.success) {
            await reverseMovement(claim.data as AdjustmentRow);
            await unclaim(id);
            return fail('The audit log could not be written, so the balance change was reversed.');
        }
        return { success: true as const, message: 'Adjustment approved and posted.', data: claim.data };
    }

    async reject(id: string, audit: { actor: AuditActor; reason: string }) {
        const { data: existing, error } = await supabase.from('balance_adjustments').select('*').eq('id', id).maybeSingle();
        if (error) return fail(error.message, 500);
        if (!existing) return fail('Adjustment not found.', 404);
        const row = existing as AdjustmentRow;
        if (row.status !== 'pending') return fail('This adjustment is no longer pending.');

        const now = new Date().toISOString();
        const { data, error: updateErr } = await supabase.from('balance_adjustments').update({
            status: 'rejected',
            rejection_reason: audit.reason,
            updated_at: now,
        }).eq('id', id).eq('status', 'pending').select('*').single();
        if (updateErr || !data) return fail(updateErr?.message || 'This adjustment was just updated. Refresh and try again.');

        const label = await partyLabel(row.party_type, row.party_id);
        const logged = await writeAuditLog({
            action: 'update',
            entityType: 'balance_adjustment',
            entityId: id,
            entityLabel: `${label} adjustment rejected`,
            reason: audit.reason,
            before: { status: 'pending' },
            after: { status: 'rejected', rejection_reason: audit.reason },
            actor: audit.actor,
        });
        if (!logged.success) {
            await supabase.from('balance_adjustments').update({
                status: 'pending',
                rejection_reason: null,
                updated_at: new Date().toISOString(),
            }).eq('id', id);
            return fail('The audit log could not be written, so the rejection was not saved.');
        }
        return { success: true as const, message: 'Adjustment rejected.', data };
    }
}

export const balanceAdjustmentService = new BalanceAdjustmentService();
