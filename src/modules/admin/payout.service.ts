import { supabase } from '../../config/supabase';
import { PaystackService } from '../payments/paystack.service';
import {
    canStartTransfer,
    friendlyTransferError,
    hasBankDetails,
    mapTransferStatus,
    payoutReference,
    payoutsEnabled,
    toKobo,
    type PayoutStatus,
} from '../../common/utils/payout';
import { type AuditActor, writeAuditLog } from './admin.audit';

export type PayoutKind = 'store' | 'courier';

export type PayoutResult = {
    success: boolean;
    message: string;
    skipped?: boolean;
    payoutStatus?: PayoutStatus | null;
    data?: any;
    statusCode?: number;
};

const TABLES: Record<PayoutKind, string> = {
    store: 'withdrawal_requests',
    courier: 'courier_withdrawal_requests',
};

const paystack = new PaystackService();

/**
 * Sends two-person-approved withdrawals through Paystack Transfers.
 *
 * Safety rules:
 *  - Off unless PAYSTACK_PAYOUTS_ENABLED=true.
 *  - Every attempt has its own reference. Before starting a new attempt the previous reference is checked with
 *    Paystack, so a transfer that is still in flight or already succeeded is never paid twice.
 *  - The attempt is claimed in the database first, so two clicks cannot start two transfers.
 *  - An unclear network result is stored as "unknown" and must be checked, never blindly retried.
 */
export class PayoutService {
    private async load(kind: PayoutKind, id: string) {
        const { data } = await supabase.from(TABLES[kind]).select('*').eq('id', id).maybeSingle();
        return data as any | null;
    }

    private async audit(kind: PayoutKind, row: any, actor: AuditActor | null | undefined, label: string, reason: string, after: unknown) {
        const who: AuditActor | null = actor?.id ? actor : row?.second_approved_by ? { id: row.second_approved_by } : null;
        if (!who) return;
        await writeAuditLog({
            action: 'update',
            entityType: kind === 'store' ? 'withdrawal_request' : 'courier_withdrawal_request',
            entityId: row.id,
            entityLabel: `${label} - ₦${Number(row.amount || 0).toLocaleString('en-NG')}`,
            reason,
            before: { status: row.status, payout_status: row.payout_status ?? null },
            after,
            actor: who,
        }).catch(() => undefined);
    }

    /** Start (or restart) the transfer for an approved withdrawal. Safe to call more than once. */
    async run(kind: PayoutKind, id: string, actor?: AuditActor | null): Promise<PayoutResult> {
        if (!payoutsEnabled()) {
            return { success: false, skipped: true, message: 'Automatic payouts are off. Transfer the funds manually, then mark it as paid.' };
        }

        let row = await this.load(kind, id);
        if (!row) return { success: false, message: 'Withdrawal not found', statusCode: 404 };
        if (String(row.status).toLowerCase() === 'paid' || row.payout_status === 'success') {
            return { success: true, message: 'This payout has already been sent.', payoutStatus: 'success', data: row };
        }
        if (String(row.status).toLowerCase() !== 'approved') {
            return { success: false, message: 'Only a fully approved withdrawal can be paid out.', statusCode: 400 };
        }

        // If an earlier attempt exists, ask Paystack what happened to it before doing anything else.
        if (row.payout_reference) {
            const synced = await this.syncFromProvider(kind, id, actor);
            if (synced.data) row = synced.data;
            if (row.payout_status === 'success' || row.status === 'paid') {
                return { success: true, message: 'Paystack reports this payout was already sent.', payoutStatus: 'success', data: row };
            }
            if (row.payout_status === 'processing') {
                return { success: false, message: 'A transfer is already in progress at Paystack. Check its status in a moment.', payoutStatus: 'processing', data: row, statusCode: 409 };
            }
            if (row.payout_status === 'unknown') {
                return { success: false, message: 'Could not confirm the previous attempt with Paystack. Try "Check status" again before retrying.', payoutStatus: 'unknown', data: row, statusCode: 409 };
            }
        }

        if (!canStartTransfer(row)) {
            return { success: false, message: 'This withdrawal cannot start a transfer right now.', payoutStatus: row.payout_status ?? null, data: row, statusCode: 409 };
        }
        if (!hasBankDetails(row)) {
            const message = 'This request has no bank code or account number. Ask the payee to update their payout account.';
            await supabase.from(TABLES[kind]).update({ payout_status: 'failed', payout_error: message, updated_at: new Date().toISOString() }).eq('id', id);
            return { success: false, message, payoutStatus: 'failed', statusCode: 400 };
        }

        // Claim this attempt so a double click cannot start two transfers.
        const attempt = Number(row.payout_attempts || 0) + 1;
        const reference = payoutReference(id, attempt);
        let claimQuery = supabase
            .from(TABLES[kind])
            .update({
                payout_provider: 'paystack',
                payout_reference: reference,
                payout_status: 'processing',
                payout_error: null,
                payout_attempts: attempt,
                payout_attempted_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
            })
            .eq('id', id)
            .eq('status', 'approved')
            .eq('payout_attempts', Number(row.payout_attempts || 0));
        claimQuery = row.payout_status ? claimQuery.eq('payout_status', row.payout_status) : claimQuery.is('payout_status', null);
        const { data: claimed } = await claimQuery.select('*').maybeSingle();
        if (!claimed) {
            return { success: false, message: 'Someone else just started this payout. Refresh to see its status.', statusCode: 409 };
        }

        try {
            const { recipientCode } = await paystack.createTransferRecipient({
                name: row.account_name || 'Sendo payee',
                accountNumber: row.account_number,
                bankCode: row.bank_code,
            });
            const transfer = await paystack.initiateTransfer({
                amountNaira: Number(row.amount),
                recipientCode,
                reference,
                reason: `Sendo ${kind === 'store' ? 'vendor' : 'rider'} payout`,
            });
            const status = mapTransferStatus(transfer.status);
            const error = status === 'needs_otp' ? friendlyTransferError('otp') : null;
            const applied = await this.apply(kind, claimed, status, { transferCode: transfer.transferCode, error }, actor, 'Transfer started');
            return {
                success: status !== 'needs_otp' && status !== 'failed',
                message:
                    status === 'success'
                        ? 'Payout sent.'
                        : status === 'needs_otp'
                          ? error!
                          : 'Transfer started. Paystack will confirm shortly.',
                payoutStatus: status,
                data: applied,
            };
        } catch (err: any) {
            const httpStatus = err?.response?.status as number | undefined;
            const apiMessage = err?.response?.data?.message || err?.message || 'Transfer failed';
            // A 4xx means Paystack refused the request and no money moved. Anything else is ambiguous.
            const definitive = typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 500;
            const status: PayoutStatus = definitive ? 'failed' : 'unknown';
            const message = definitive
                ? friendlyTransferError(String(apiMessage))
                : 'Paystack did not answer clearly. The transfer may or may not have gone through. Use "Check status" before retrying.';
            const applied = await this.apply(kind, claimed, status, { error: message }, actor, 'Transfer attempt');
            return { success: false, message, payoutStatus: status, data: applied, statusCode: definitive ? 400 : 502 };
        }
    }

    /** Ask Paystack for the latest state of this withdrawal's current reference and store it. */
    async syncFromProvider(kind: PayoutKind, id: string, actor?: AuditActor | null): Promise<PayoutResult> {
        const row = await this.load(kind, id);
        if (!row) return { success: false, message: 'Withdrawal not found', statusCode: 404 };
        if (!row.payout_reference) return { success: false, message: 'No transfer has been started for this withdrawal.', data: row, statusCode: 400 };
        try {
            const found = await paystack.verifyTransfer(row.payout_reference);
            if (!found) {
                // Paystack has no record: the request never reached it, so a retry is safe.
                const applied = await this.apply(kind, row, 'failed', { error: 'Paystack has no record of this attempt, so no money moved. You can retry.' }, actor, 'Status check');
                return { success: true, message: 'Paystack has no record of this attempt. You can retry.', payoutStatus: 'failed', data: applied };
            }
            const status = mapTransferStatus(found.status);
            const applied = await this.apply(
                kind,
                row,
                status,
                { transferCode: found.transferCode, error: status === 'failed' || status === 'reversed' ? found.reason || `Transfer ${status}` : null },
                actor,
                'Status check',
            );
            return { success: true, message: `Paystack reports: ${status.replace('_', ' ')}.`, payoutStatus: status, data: applied };
        } catch (err: any) {
            return { success: false, message: 'Could not reach Paystack. Try again shortly.', payoutStatus: row.payout_status ?? null, data: row, statusCode: 502 };
        }
    }

    /** Apply a Paystack webhook (transfer.success / failed / reversed). Idempotent. */
    async handleWebhook(event: string, data: any): Promise<void> {
        const reference = String(data?.reference || '');
        if (!reference.startsWith('sendo-wd-')) return;

        for (const kind of ['store', 'courier'] as PayoutKind[]) {
            const { data: row } = await supabase.from(TABLES[kind]).select('*').eq('payout_reference', reference).maybeSingle();
            if (!row) continue;

            // The amount must match what we asked Paystack to send.
            if (data?.amount != null && Number(data.amount) !== toKobo(Number(row.amount))) {
                console.warn(`[PAYSTACK_WEBHOOK] Amount mismatch for ${reference}; ignored.`);
                return;
            }
            const status: PayoutStatus =
                event === 'transfer.success' ? 'success' : event === 'transfer.reversed' ? 'reversed' : 'failed';
            await this.apply(
                kind,
                row,
                status,
                { transferCode: data?.transfer_code ? String(data.transfer_code) : null, error: status === 'success' ? null : data?.reason || `Transfer ${status}` },
                undefined,
                'Paystack webhook',
            );
            return;
        }
    }

    /** Store a status. A success also marks the withdrawal paid. */
    private async apply(
        kind: PayoutKind,
        row: any,
        status: PayoutStatus,
        extra: { transferCode?: string | null; error?: string | null },
        actor: AuditActor | null | undefined,
        source: string,
    ): Promise<any> {
        const now = new Date().toISOString();
        const patch: Record<string, unknown> = {
            payout_status: status,
            payout_error: extra.error ?? null,
            updated_at: now,
        };
        if (extra.transferCode) patch.payout_transfer_code = extra.transferCode;

        // Never move a finished payout backwards.
        if (row.payout_status === 'success' && status !== 'success') return row;

        if (status === 'success') {
            patch.status = 'paid';
            patch.paid_at = now;
        }
        const { data: updated } = await supabase
            .from(TABLES[kind])
            .update(patch)
            .eq('id', row.id)
            .eq('status', 'approved')
            .select('*')
            .maybeSingle();
        const result = updated || (await this.load(kind, row.id));

        const firstTimeSuccess = status === 'success' && row.status !== 'paid' && !!updated;
        if (firstTimeSuccess) {
            await this.audit(kind, row, actor, 'Payout sent', `${source}: Paystack transfer succeeded`, { status: 'paid', payout_status: 'success' });
            await this.notifyPaid(kind, result).catch((e) => console.warn('[payout] notify failed:', e?.message || e));
        } else if (status === 'failed' || status === 'reversed') {
            await this.audit(kind, row, actor, `Payout ${status}`, `${source}: ${extra.error || status}`, { payout_status: status });
        }
        return result;
    }

    private async notifyPaid(kind: PayoutKind, row: any) {
        const { AdminTransactionsService } = await import('./admin.transactions.service');
        const svc = new AdminTransactionsService();
        if (kind === 'store') await svc.notifyWithdrawalApproved(row);
        else await svc.notifyCourierWithdrawalApproved(row);
    }
}

export const payoutService = new PayoutService();
