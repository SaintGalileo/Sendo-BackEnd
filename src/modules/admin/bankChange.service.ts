import { supabase } from '../../config/supabase';
import {
    BankDetails,
    canReviewBankChange,
    coolingOffUntil,
    hasAccount,
    isDueToApply,
    maskAccountNumber,
    sameAccount,
} from '../../common/utils/bankChange';
import { AuditActor, requireAuditReason, writeAuditLog } from './admin.audit';

export type BankOwnerType = 'merchant' | 'courier';

const tableFor = (t: BankOwnerType) => (t === 'merchant' ? 'merchants' : 'couriers');

type NewDetails = { bankName: string; bankCode: string; accountNumber: string; accountName: string };

function toDetails(d: NewDetails): BankDetails {
    return { bank_name: d.bankName, bank_code: d.bankCode, account_number: d.accountNumber, account_name: d.accountName };
}

/** Audit-safe view: account numbers are masked. */
function auditView(d: BankDetails | null | undefined) {
    if (!d) return null;
    return {
        bank_name: d.bank_name ?? null,
        account_number: maskAccountNumber(d.account_number),
        account_name: d.account_name ?? null,
    };
}

/** Write the details onto the merchant or courier row and keep the account history in step. */
async function activateAccount(ownerType: BankOwnerType, ownerId: string, d: BankDetails, verifiedBy: string | null) {
    const payload: Record<string, unknown> = {
        account_number: d.account_number,
        bank_code: d.bank_code,
        bank_name: d.bank_name,
        account_name: d.account_name,
    };
    if (ownerType === 'courier') {
        payload.payout_account = {
            account_number: d.account_number,
            bank_code: d.bank_code,
            bank_name: d.bank_name,
            account_name: d.account_name,
        };
    }
    const { error } = await supabase.from(tableFor(ownerType)).update(payload).eq('id', ownerId);
    if (error) throw new Error(error.message);

    const nowIso = new Date().toISOString();
    await supabase
        .from('payout_bank_accounts')
        .update({ status: 'superseded', superseded_at: nowIso })
        .eq('owner_type', ownerType)
        .eq('owner_id', ownerId)
        .eq('status', 'active');
    const { error: insErr } = await supabase.from('payout_bank_accounts').insert([
        {
            owner_type: ownerType,
            owner_id: ownerId,
            bank_name: d.bank_name,
            bank_code: d.bank_code,
            account_number: d.account_number,
            account_name: d.account_name,
            status: 'active',
            verified_by: verifiedBy,
            verified_at: verifiedBy ? nowIso : null,
        },
    ]);
    if (insErr) throw new Error(insErr.message);
}

export class BankChangeService {
    /**
     * Called when a merchant or courier saves payout details.
     * First time: the account is set straight away. After that: a change request is created and the
     * current account stays in place until the change is reviewed and its cooling-off period ends.
     */
    async submitPayoutAccount(args: {
        ownerType: BankOwnerType;
        ownerId: string;
        ownerLabel: string;
        requestedBy: string | null;
        current: BankDetails | null;
        next: NewDetails;
    }): Promise<{ applied: boolean; pending: boolean; unchanged: boolean; requestId?: string }> {
        const next = toDetails(args.next);

        if (!hasAccount(args.current)) {
            await activateAccount(args.ownerType, args.ownerId, next, null);
            return { applied: true, pending: false, unchanged: false };
        }
        if (sameAccount(args.current, next)) {
            return { applied: false, pending: false, unchanged: true };
        }

        // Make sure the account currently in use is in the history, so reviewers can see what it replaces.
        const { data: active } = await supabase
            .from('payout_bank_accounts')
            .select('id')
            .eq('owner_type', args.ownerType)
            .eq('owner_id', args.ownerId)
            .eq('status', 'active')
            .maybeSingle();
        if (!active) {
            await supabase.from('payout_bank_accounts').insert([
                {
                    owner_type: args.ownerType,
                    owner_id: args.ownerId,
                    bank_name: args.current!.bank_name,
                    bank_code: args.current!.bank_code,
                    account_number: args.current!.account_number,
                    account_name: args.current!.account_name,
                    status: 'active',
                },
            ]);
        }

        // A newer request replaces an older one that has not been applied.
        await supabase
            .from('bank_account_change_requests')
            .update({ status: 'cancelled' })
            .eq('owner_type', args.ownerType)
            .eq('owner_id', args.ownerId)
            .in('status', ['pending', 'approved']);

        const { data, error } = await supabase
            .from('bank_account_change_requests')
            .insert([
                {
                    owner_type: args.ownerType,
                    owner_id: args.ownerId,
                    owner_label: args.ownerLabel,
                    requested_by: args.requestedBy,
                    old_bank_name: args.current!.bank_name ?? null,
                    old_bank_code: args.current!.bank_code ?? null,
                    old_account_number: args.current!.account_number ?? null,
                    old_account_name: args.current!.account_name ?? null,
                    new_bank_name: next.bank_name,
                    new_bank_code: next.bank_code,
                    new_account_number: next.account_number,
                    new_account_name: next.account_name,
                    status: 'pending',
                },
            ])
            .select('id')
            .single();
        if (error) throw new Error(error.message);
        return { applied: false, pending: true, unchanged: false, requestId: data?.id };
    }

    /** Apply every approved change whose cooling-off period has ended. Safe to call often. */
    async applyDueChanges(): Promise<number> {
        const { data } = await supabase
            .from('bank_account_change_requests')
            .select('*')
            .eq('status', 'approved')
            .lte('cooling_off_until', new Date().toISOString());
        let applied = 0;
        for (const c of (data || []) as any[]) {
            if (!isDueToApply(c, new Date())) continue;
            try {
                // Claim the row first so two callers cannot apply the same change.
                const { data: claimed } = await supabase
                    .from('bank_account_change_requests')
                    .update({ status: 'applied', applied_at: new Date().toISOString() })
                    .eq('id', c.id)
                    .eq('status', 'approved')
                    .select('id')
                    .maybeSingle();
                if (!claimed) continue;
                await activateAccount(
                    c.owner_type,
                    c.owner_id,
                    {
                        bank_name: c.new_bank_name,
                        bank_code: c.new_bank_code,
                        account_number: c.new_account_number,
                        account_name: c.new_account_name,
                    },
                    c.reviewed_by,
                );
                applied += 1;
                if (c.reviewed_by) {
                    await writeAuditLog({
                        action: 'update',
                        entityType: 'payout_bank_account',
                        entityId: c.owner_id,
                        entityLabel: `${c.owner_label || c.owner_type} payout account changed`,
                        reason: c.review_note && c.review_note.length >= 3 ? c.review_note : 'Approved bank change took effect',
                        before: auditView({ bank_name: c.old_bank_name, account_number: c.old_account_number, account_name: c.old_account_name }),
                        after: auditView({ bank_name: c.new_bank_name, account_number: c.new_account_number, account_name: c.new_account_name }),
                        actor: { id: c.reviewed_by },
                    }).catch(() => undefined);
                }
            } catch (e) {
                console.error('[bank-change] apply failed', c.id, (e as Error).message);
                // Put it back so the next run retries.
                await supabase.from('bank_account_change_requests').update({ status: 'approved', applied_at: null }).eq('id', c.id);
            }
        }
        return applied;
    }

    async list(opts: { status?: string; page?: number; limit?: number }) {
        await this.applyDueChanges();
        const page = Math.max(opts.page || 1, 1);
        const limit = Math.min(Math.max(opts.limit || 20, 1), 100);
        let query = supabase
            .from('bank_account_change_requests')
            .select('*', { count: 'exact' })
            .order('created_at', { ascending: false })
            .range((page - 1) * limit, page * limit - 1);
        if (opts.status && opts.status !== 'all') query = query.eq('status', opts.status);
        const { data, count, error } = await query;
        if (error) return { success: false, message: error.message, data: null };

        const rows = ((data || []) as any[]).map((r) => ({
            id: r.id,
            owner_type: r.owner_type,
            owner_id: r.owner_id,
            owner_label: r.owner_label,
            status: r.status,
            reason: r.review_note,
            requested_by: r.requested_by,
            reviewed_by: r.reviewed_by,
            reviewed_at: r.reviewed_at,
            cooling_off_until: r.cooling_off_until,
            applied_at: r.applied_at,
            created_at: r.created_at,
            old: { bank_name: r.old_bank_name, account_number: r.old_account_number, account_name: r.old_account_name },
            next: { bank_name: r.new_bank_name, account_number: r.new_account_number, account_name: r.new_account_name },
        }));
        return {
            success: true,
            data: rows,
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        };
    }

    async decide(id: string, decision: 'approved' | 'rejected', audit: { actor: AuditActor; reason: string }) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)', data: null, statusCode: 400 };

        const { data: existing } = await supabase.from('bank_account_change_requests').select('*').eq('id', id).maybeSingle();
        if (!existing) return { success: false, message: 'Bank change request not found', data: null, statusCode: 404 };
        if (existing.status !== 'pending') {
            return { success: false, message: `This request is already ${existing.status}`, data: null, statusCode: 400 };
        }
        if (!canReviewBankChange(existing.requested_by, audit.actor.id)) {
            return { success: false, message: 'You cannot review a change you requested', data: null, statusCode: 403 };
        }

        const now = new Date();
        const patch: Record<string, unknown> = {
            status: decision,
            reviewed_by: audit.actor.id,
            reviewed_at: now.toISOString(),
            review_note: reason,
            cooling_off_until: decision === 'approved' ? coolingOffUntil(now).toISOString() : null,
        };
        const { data, error } = await supabase
            .from('bank_account_change_requests')
            .update(patch)
            .eq('id', id)
            .eq('status', 'pending')
            .select('*')
            .single();
        if (error || !data) {
            return { success: false, message: error?.message || 'This request was just updated. Refresh and try again.', data: null, statusCode: 409 };
        }

        await writeAuditLog({
            action: 'update',
            entityType: 'bank_account_change_request',
            entityId: id,
            entityLabel: `${decision === 'approved' ? 'Approved' : 'Rejected'} bank change for ${existing.owner_label || existing.owner_type}`,
            reason,
            before: { status: 'pending', account: auditView({ bank_name: existing.old_bank_name, account_number: existing.old_account_number, account_name: existing.old_account_name }) },
            after: {
                status: decision,
                cooling_off_until: patch.cooling_off_until,
                account: auditView({ bank_name: existing.new_bank_name, account_number: existing.new_account_number, account_name: existing.new_account_name }),
            },
            actor: audit.actor,
        }).catch(() => undefined);

        return {
            success: true,
            message:
                decision === 'approved'
                    ? 'Approved. The new account takes effect after the cooling-off period.'
                    : 'Bank change rejected. The current account stays in place.',
            data,
            statusCode: 200,
        };
    }

    /** Admin override: set payout bank immediately (audited). */
    async adminSetPayoutBank(
        ownerType: BankOwnerType,
        ownerId: string,
        ownerLabel: string,
        next: NewDetails,
        audit: { actor: AuditActor; reason: string },
    ) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)', data: null };

        const { data: existing } = await supabase.from(tableFor(ownerType)).select('*').eq('id', ownerId).maybeSingle();
        if (!existing) return { success: false, message: `${ownerType === 'merchant' ? 'Merchant' : 'Courier'} not found`, data: null };

        const before = auditView({
            bank_name: existing.bank_name,
            account_number: existing.account_number,
            account_name: existing.account_name,
        });

        await activateAccount(ownerType, ownerId, toDetails(next), audit.actor.id);

        const { data: afterRow } = await supabase.from(tableFor(ownerType)).select('*').eq('id', ownerId).maybeSingle();
        await writeAuditLog({
            action: 'update',
            entityType: 'payout_bank_account',
            entityId: ownerId,
            entityLabel: `${ownerLabel} payout bank set by admin`,
            reason,
            before,
            after: auditView({
                bank_name: afterRow?.bank_name,
                account_number: afterRow?.account_number,
                account_name: afterRow?.account_name,
            }),
            actor: audit.actor,
        }).catch(() => undefined);

        return { success: true, message: 'Payout bank account updated', data: afterRow };
    }

    /** Admin override: clear payout bank details (audited). */
    async adminClearPayoutBank(
        ownerType: BankOwnerType,
        ownerId: string,
        ownerLabel: string,
        audit: { actor: AuditActor; reason: string },
    ) {
        const reason = requireAuditReason(audit.reason);
        if (!reason) return { success: false, message: 'A note is required (min 3 characters)', data: null };

        const { data: existing } = await supabase.from(tableFor(ownerType)).select('*').eq('id', ownerId).maybeSingle();
        if (!existing) return { success: false, message: `${ownerType === 'merchant' ? 'Merchant' : 'Courier'} not found`, data: null };

        const before = auditView({
            bank_name: existing.bank_name,
            account_number: existing.account_number,
            account_name: existing.account_name,
        });

        const patch: Record<string, unknown> = {
            account_number: null,
            bank_code: null,
            bank_name: null,
            account_name: null,
        };
        if (ownerType === 'courier') patch.payout_account = null;

        const { error } = await supabase.from(tableFor(ownerType)).update(patch).eq('id', ownerId);
        if (error) return { success: false, message: error.message, data: null };

        const nowIso = new Date().toISOString();
        await supabase
            .from('payout_bank_accounts')
            .update({ status: 'superseded', superseded_at: nowIso })
            .eq('owner_type', ownerType)
            .eq('owner_id', ownerId)
            .eq('status', 'active');

        await writeAuditLog({
            action: 'update',
            entityType: 'payout_bank_account',
            entityId: ownerId,
            entityLabel: `${ownerLabel} payout bank cleared by admin`,
            reason,
            before,
            after: null,
            actor: audit.actor,
        }).catch(() => undefined);

        return { success: true, message: 'Payout bank account cleared', data: null };
    }

    /** True while a change for this payee is in review or cooling off. */
    async hasOpenChange(ownerType: BankOwnerType, ownerId: string): Promise<boolean> {
        await this.applyDueChanges();
        const { count } = await supabase
            .from('bank_account_change_requests')
            .select('id', { count: 'exact', head: true })
            .eq('owner_type', ownerType)
            .eq('owner_id', ownerId)
            .in('status', ['pending', 'approved']);
        return (count || 0) > 0;
    }
}

export const bankChangeService = new BankChangeService();
