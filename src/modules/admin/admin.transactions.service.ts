import { supabase } from '../../config/supabase';
import { LAGOS_TIMEZONE, lagosDateKey } from '../../common/utils/lagosTime';
import { MerchantEarningsService } from '../merchant/earnings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../notifications/email.service';
import { decideApproval, isComplete } from '../../common/utils/twoPersonApproval';
import { type AuditActor, writeAuditLog } from './admin.audit';
import { bankChangeService } from './bankChange.service';
import { recordLedgerEntry } from './ledger.service';
import { payoutService } from './payout.service';
import { cityAdminService } from './cityAdmin.service';
import { payoutsEnabled } from '../../common/utils/payout';

interface PaginationFilters {
    page?: number;
    limit?: number;
    dateFrom?: string;
    dateTo?: string;
    status?: string;
    search?: string;
}

type EmptyList = {
    success: true;
    data: unknown[];
    message: string;
    pagination?: { page: number; limit: number; total: number; totalPages: number };
};

function buildPagination(page = 1, limit = 20) {
    const from = (page - 1) * limit;
    const to = from + limit - 1;
    return { from, to, page, limit };
}

function emptyList(message: string, page = 1, limit = 20): EmptyList {
    return {
        success: true,
        data: [],
        message,
        pagination: { page, limit, total: 0, totalPages: 0 },
    };
}

function isMissingRelation(error: { code?: string; message?: string } | null | undefined): boolean {
    if (!error) return false;
    const msg = String(error.message || '').toLowerCase();
    return (
        error.code === '42P01' ||
        error.code === 'PGRST205' ||
        error.code === 'PGRST204' ||
        msg.includes('does not exist') ||
        msg.includes('could not find') ||
        msg.includes('schema cache')
    );
}

function num(v: unknown): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

function merchantName(row: Record<string, unknown>): string {
    const m = row.merchant as { name?: string } | null | undefined;
    return String(m?.name ?? row.store_name ?? row.merchant_name ?? row.provider ?? '—');
}

/** Prefer canonical `total_price`; keep legacy aliases as fallback. */
function orderTotal(row: Record<string, unknown>): number {
    return num(row.total_price ?? row.total_amount ?? row.total ?? row.amount);
}

function orderTax(row: Record<string, unknown>): number {
    return num(row.tax_amount ?? row.tax ?? row.vat ?? row.vat_amount);
}

function orderDeliveryFee(row: Record<string, unknown>): number {
    return num(row.delivery_fee ?? row.deliveryFee ?? row.fee);
}

function orderStatus(row: Record<string, unknown>): string {
    return String(row.status ?? row.order_status ?? '—');
}

function merchantTypeLabel(type: unknown): string {
    const t = String(type || '').trim();
    if (!t) return '—';
    return t
        .split('_')
        .map((p) => (p ? p[0].toUpperCase() + p.slice(1) : p))
        .join(' ');
}

function applyDateRange<T extends { gte: (col: string, val: string) => T; lte: (col: string, val: string) => T }>(
    query: T,
    dateFrom?: string,
    dateTo?: string,
): T {
    let q = query;
    if (dateFrom) q = q.gte('created_at', dateFrom);
    if (dateTo) q = q.lte('created_at', dateTo);
    return q;
}

async function getKvList(key: string): Promise<Record<string, unknown>[]> {
    const { data, error } = await supabase.from('admin_settings').select('value').eq('key', key).maybeSingle();
    if (error || !data) return [];
    return Array.isArray(data.value) ? (data.value as Record<string, unknown>[]) : [];
}

/** Try `withdrawals` then `withdraw_requests`; filter store vs courier via type/role. */
async function queryWithdrawTable(
    type: 'store' | 'courier',
    filters: PaginationFilters,
) {
    const { from, to, page, limit } = buildPagination(filters.page, filters.limit);
    const tables = ['withdrawals', 'withdraw_requests'] as const;
    const typeValues =
        type === 'store'
            ? ['store', 'merchant', 'vendor', 'restaurant']
            : ['courier', 'delivery', 'deliveryman', 'rider'];

    for (const table of tables) {
        // Prefer explicit type column
        let typedQuery = supabase
            .from(table)
            .select('*', { count: 'exact' })
            .in('type', typeValues)
            .order('created_at', { ascending: false })
            .range(from, to);

        typedQuery = applyDateRange(typedQuery, filters.dateFrom, filters.dateTo);
        if (filters.status) typedQuery = typedQuery.eq('status', filters.status);

        const typed = await typedQuery;
        if (!typed.error) {
            const total = typed.count || 0;
            return {
                success: true as const,
                data: typed.data || [],
                pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 0 },
            };
        }

        // Column may be `role` instead of `type`
        if (!isMissingRelation(typed.error)) {
            let roleQuery = supabase
                .from(table)
                .select('*', { count: 'exact' })
                .in('role', typeValues)
                .order('created_at', { ascending: false })
                .range(from, to);

            roleQuery = applyDateRange(roleQuery, filters.dateFrom, filters.dateTo);
            if (filters.status) roleQuery = roleQuery.eq('status', filters.status);

            const roleResult = await roleQuery;
            if (!roleResult.error) {
                const total = roleResult.count || 0;
                return {
                    success: true as const,
                    data: roleResult.data || [],
                    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 0 },
                };
            }

            // Table exists but filter columns missing — return unfiltered page with honest message
            if (!isMissingRelation(roleResult.error)) {
                let fallback = supabase
                    .from(table)
                    .select('*', { count: 'exact' })
                    .order('created_at', { ascending: false })
                    .range(from, to);
                fallback = applyDateRange(fallback, filters.dateFrom, filters.dateTo);
                const fb = await fallback;
                if (!fb.error) {
                    const total = fb.count || 0;
                    return {
                        success: true as const,
                        data: fb.data || [],
                        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 0 },
                        message: `Could not filter ${table} by ${type}; returned unfiltered rows`,
                    };
                }
            }
        }
    }

    return emptyList('Withdrawals / withdraw_requests table not available yet', page, limit);
}

export class AdminTransactionsService {
    async getTransactionReport(dateFrom?: string, dateTo?: string) {
        let query = supabase
            .from('orders')
            .select('total_price, delivery_fee, status, payment_status, payment_method, created_at')
            .eq('status', 'delivered');

        query = applyDateRange(query, dateFrom, dateTo);

        const { data, error } = await query;
        if (error) return { success: false, message: error.message, data: null };

        const totalRevenue = (data || []).reduce((s, o) => s + orderTotal(o as Record<string, unknown>), 0);
        const totalDeliveryFees = (data || []).reduce(
            (s, o) => s + orderDeliveryFee(o as Record<string, unknown>),
            0,
        );

        return {
            success: true,
            data: {
                totalRevenue,
                totalDeliveryFees,
                totalOrders: data?.length || 0,
                adminCommission: totalRevenue * 0.1,
            },
        };
    }

    async getWithdrawRequests(type: 'store' | 'courier', page = 1, limit = 20) {
        return queryWithdrawTable(type, { page, limit });
    }

    async getAccountTransactions(filters: PaginationFilters) {
        const { from, to, page, limit } = buildPagination(filters.page, filters.limit);

        let query = supabase
            .from('transactions')
            .select('*', { count: 'exact' })
            .order('created_at', { ascending: false })
            .range(from, to);

        query = applyDateRange(query, filters.dateFrom, filters.dateTo);
        if (filters.status) query = query.eq('status', filters.status);

        const { data, error, count } = await query;

        if (error) {
            return emptyList('Transactions table not available yet', page, limit);
        }

        const total = count || 0;
        return {
            success: true,
            data: data || [],
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
    }

    async createAccountTransaction(body: Record<string, unknown>) {
        const amount = num(body.amount);
        if (!amount && body.amount !== 0) {
            return { success: false, message: 'amount is required', data: null };
        }

        const payload: Record<string, unknown> = {
            amount,
            type: body.type ?? 'credit',
            note: body.note ?? body.description ?? null,
            description: body.description ?? body.note ?? null,
            reference: body.reference ?? null,
            status: body.status ?? 'completed',
            collect_from: body.collect_from ?? body.collectFrom ?? null,
            source_name: body.source_name ?? body.sourceName ?? null,
            source_type: body.source_type ?? body.sourceType ?? body.type ?? null,
        };

        // Drop nulls so missing columns are less likely to fail inserts
        for (const key of Object.keys(payload)) {
            if (payload[key] === null || payload[key] === undefined) delete payload[key];
        }

        const { data, error } = await supabase
            .from('transactions')
            .insert(payload)
            .select('*')
            .maybeSingle();

        if (error) {
            if (isMissingRelation(error)) {
                return {
                    success: false,
                    message: 'Transactions table not available yet',
                    data: null,
                };
            }
            // Retry with a minimal payload if some columns don't exist
            const minimal = { amount, type: payload.type, note: payload.note ?? payload.description };
            const retry = await supabase.from('transactions').insert(minimal).select('*').maybeSingle();
            if (retry.error) {
                return {
                    success: false,
                    message: retry.error.message || error.message,
                    data: null,
                };
            }
            return { success: true, data: retry.data };
        }

        return { success: true, data };
    }

    async getStoreWithdrawals(filters: PaginationFilters) {
        const { from, to, page, limit } = buildPagination(filters.page, filters.limit);

        let query = supabase
            .from('withdrawal_requests')
            .select('*', { count: 'exact' })
            .order('created_at', { ascending: false })
            .range(from, to);

        query = applyDateRange(query, filters.dateFrom, filters.dateTo);
        if (filters.status && filters.status !== 'all') {
            query = query.eq('status', filters.status.toLowerCase());
        }

        const res = await query;
        if (!res.error) {
            const rawRows = res.data || [];
            const merchantIds = Array.from(
                new Set(rawRows.map((r: any) => r.merchant_id).filter(Boolean))
            );
            const merchantMap: Record<string, any> = {};
            if (merchantIds.length > 0) {
                const { data: merchantsData } = await supabase
                    .from('merchants')
                    .select('id, name, phone, contact_email, logo_url')
                    .in('id', merchantIds);
                for (const m of merchantsData || []) {
                    merchantMap[m.id] = m;
                }
            }

            const enriched = rawRows.map((r: any) => {
                const m = r.merchant_id ? merchantMap[r.merchant_id] : null;
                return {
                    ...r,
                    merchant: m?.name || r.merchant || r.store_name || r.account_name || 'Merchant',
                    store_name: m?.name || r.store_name || r.merchant || 'Merchant',
                    merchant_phone: m?.phone || null,
                    merchant_email: m?.contact_email || null,
                    merchant_logo: m?.logo_url || null,
                };
            });

            const total = res.count || 0;
            return {
                success: true as const,
                data: enriched,
                pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 0 },
            };
        }

        return queryWithdrawTable('store', filters);
    }

    async updateStoreWithdrawalStatus(
        id: string,
        status: string,
        reason?: string | null,
        actor?: AuditActor | null,
    ) {
        return this.decideWithdrawal('store', id, status, reason, actor);
    }

    /**
     * Shared by store and courier withdrawals.
     * Approving needs TWO different finance approvers: the first records an approval (no money moves),
     * the second releases the request. Rejecting needs one approver and a reason.
     */
    private async decideWithdrawal(
        kind: 'store' | 'courier',
        id: string,
        status: string,
        reason: string | null | undefined,
        actor: AuditActor | null | undefined,
    ) {
        const table = kind === 'store' ? 'withdrawal_requests' : 'courier_withdrawal_requests';
        const label = kind === 'store' ? 'Withdrawal request' : 'Courier withdrawal request';
        const fail = (message: string, extra: Record<string, unknown> = {}) => ({
            success: false as const,
            message,
            data: null,
            ...extra,
        });

        if (!actor?.id) return fail('Unauthorized', { statusCode: 401 });

        const normalized = String(status || '').trim().toLowerCase();
        if (!['approved', 'paid', 'rejected', 'denied', 'pending'].includes(normalized)) {
            return fail('Invalid withdrawal status');
        }
        const finalStatus = normalized === 'denied' ? 'rejected' : normalized;
        const note = reason && reason.trim() ? reason.trim() : null;

        const { data: existing, error: findErr } = await supabase.from(table).select('*').eq('id', id).maybeSingle();
        if (findErr || !existing) return fail(findErr?.message || `${label} not found`);

        const audit = async (action: string, extra: Record<string, unknown>, defaultReason: string) => {
            await writeAuditLog({
                action: 'update',
                entityType: kind === 'store' ? 'withdrawal_request' : 'courier_withdrawal_request',
                entityId: id,
                entityLabel: `${action} - ₦${Number(existing.amount || 0).toLocaleString('en-NG')}`,
                reason: note && note.length >= 3 ? note : defaultReason,
                before: { status: existing.status, first_approved_by: existing.first_approved_by ?? null },
                after: extra,
                actor,
            }).catch(() => undefined);
        };

        if (finalStatus === 'pending') {
            return fail('A request cannot be moved back to pending');
        }

        // Rejection: one approver, with a reason, only while still open.
        if (finalStatus === 'rejected') {
            if (isComplete(existing)) return fail('This request is already approved and cannot be rejected');
            if (!note || note.length < 3) return fail('A reason is required to reject a withdrawal');
            const { data, error } = await supabase
                .from(table)
                .update({ status: 'rejected', rejection_reason: note, updated_at: new Date().toISOString() })
                .eq('id', id)
                .select('*')
                .single();
            if (error) return fail(error.message);
            await audit('Rejected', { status: 'rejected' }, 'Withdrawal rejected');
            return { success: true, message: `${label} marked as rejected`, data };
        }

        // Marking an already two-person-approved request as paid (the bank transfer was completed).
        if (String(existing.status || '').toLowerCase() === 'approved' && finalStatus === 'paid') {
            if (payoutsEnabled() && ['processing', 'unknown'].includes(String(existing.payout_status || ''))) {
                return fail('A Paystack transfer is in progress for this request. Use "Check status" instead of marking it paid by hand.', {
                    statusCode: 409,
                });
            }
            const { data, error } = await supabase
                .from(table)
                .update({ status: 'paid', paid_at: new Date().toISOString(), updated_at: new Date().toISOString() })
                .eq('id', id)
                .eq('status', 'approved')
                .select('*')
                .single();
            if (error) return fail(error.message);
            await audit('Marked paid', { status: 'paid' }, 'Withdrawal marked as paid');
            return { success: true, message: `${label} marked as paid`, data };
        }

        // Hold approvals while the payee's bank details are being changed, so money cannot be sent to an account
        // that is in review or still cooling off.
        const ownerId = kind === 'store' ? existing.merchant_id : existing.courier_id;
        if (ownerId && (await bankChangeService.hasOpenChange(kind === 'store' ? 'merchant' : 'courier', ownerId))) {
            return fail('This payee has a bank account change in review. Resolve it in Bank Changes before approving a payout.', {
                statusCode: 409,
            });
        }

        const decision = decideApproval(existing, actor.id);

        if (decision.action === 'already_complete') {
            return { success: true, message: `${label} is already ${existing.status}`, data: existing };
        }
        if (decision.action === 'blocked') {
            return fail(decision.message, { statusCode: decision.code === 'self_approval' ? 403 : 400 });
        }

        // Payouts need a super admin and the city admin for the payee's state, as two different people.
        const signoff = await cityAdminService.checkWithdrawalSignoff(
            kind,
            existing,
            actor.id,
            decision.action === 'second' ? existing.first_approved_by : null,
        );
        if (!signoff.ok) return fail(signoff.message, { statusCode: 403 });

        const nowIso = new Date().toISOString();

        if (decision.action === 'first') {
            const { data, error } = await supabase
                .from(table)
                .update({ first_approved_by: actor.id, first_approved_at: nowIso, updated_at: nowIso })
                .eq('id', id)
                .eq('status', 'pending')
                .is('first_approved_by', null)
                .select('*')
                .single();
            if (error || !data) return fail(error?.message || 'This request was just updated by someone else. Refresh and try again.');
            await audit('First approval', { first_approved_by: actor.id }, 'First approval recorded');
            return {
                success: true,
                message: 'First approval recorded. A different finance approver must give the second approval before funds are released.',
                awaitingSecondApproval: true,
                data,
            };
        }

        // Second approval: check funds, claim the row, debit, record in the ledger.
        const amount = Number(existing.amount || 0);

        if (kind === 'courier' && existing.courier_id) {
            const [{ data: earnRows }, { data: paidRows }] = await Promise.all([
                supabase.from('courier_earnings').select('amount').eq('courier_id', existing.courier_id),
                supabase
                    .from('courier_withdrawal_requests')
                    .select('amount')
                    .eq('courier_id', existing.courier_id)
                    .in('status', ['approved', 'paid']),
            ]);
            const totalEarned = (earnRows || []).reduce((s, r: any) => s + Number(r.amount || 0), 0);
            const totalWithdrawn = (paidRows || []).reduce((s, r: any) => s + Number(r.amount || 0), 0);
            const available = Math.max(0, totalEarned - totalWithdrawn);
            if (available < amount) {
                return fail(
                    `Insufficient courier balance (available: ₦${available.toLocaleString()}, requested: ₦${amount.toLocaleString()})`,
                );
            }
        }

        const claim = await supabase
            .from(table)
            .update({ status: 'approved', second_approved_by: actor.id, second_approved_at: nowIso, updated_at: nowIso })
            .eq('id', id)
            .eq('status', 'pending')
            .eq('first_approved_by', existing.first_approved_by)
            .select('*')
            .single();
        if (claim.error || !claim.data) {
            return fail(claim.error?.message || 'This request was just updated by someone else. Refresh and try again.');
        }

        if (kind === 'store' && existing.merchant_id) {
            try {
                await new MerchantEarningsService().debitBalance(existing.merchant_id, amount);
            } catch (debitErr: any) {
                // Undo the claim so the request can be retried once the balance is sorted out.
                await supabase
                    .from(table)
                    .update({ status: 'pending', second_approved_by: null, second_approved_at: null })
                    .eq('id', id);
                return fail(debitErr?.message || 'Failed to debit merchant earnings balance');
            }
        }

        await recordLedgerEntry({
            entryType: 'withdrawal_payout',
            partyType: kind === 'store' ? 'merchant' : 'courier',
            partyId: kind === 'store' ? existing.merchant_id : existing.courier_id,
            direction: 'debit',
            amount,
            withdrawalId: id,
            reference: `withdrawal:${id}:payout`,
            description: `Payout approved by two approvers to ${existing.bank_name || 'bank'} ${existing.account_number || ''}`.trim(),
            createdBy: actor.id,
        });
        await audit('Second approval', { status: 'approved', second_approved_by: actor.id }, 'Second approval, payout released');

        // With automatic payouts on, send the money now. The payee is told once Paystack confirms it.
        if (payoutsEnabled()) {
            const payout = await payoutService.run(kind, id, actor);
            return {
                success: true,
                message: payout.success
                    ? `${label} approved by two approvers. ${payout.message}`
                    : `${label} approved by two approvers, but the payout needs attention: ${payout.message}`,
                payout: { status: payout.payoutStatus ?? null, message: payout.message },
                data: payout.data || claim.data,
            };
        }

        const notify = kind === 'store' ? this.notifyWithdrawalApproved(claim.data) : this.notifyCourierWithdrawalApproved(claim.data);
        await notify.catch((err) => {
            console.warn('[decideWithdrawal] Notification warning:', err?.message || err);
        });

        return {
            success: true,
            message: `${label} approved by two approvers. Transfer the funds, then mark it as paid.`,
            data: claim.data,
        };
    }

    async notifyWithdrawalApproved(withdrawal: any): Promise<void> {
        const amountNum = Number(withdrawal.amount || 0);
        const formattedAmount = `₦${amountNum.toLocaleString('en-NG', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        })}`;
        const bankName = withdrawal.bank_name || 'your bank account';
        const accountNumber = withdrawal.account_number || '';
        const accountName = withdrawal.account_name || '';

        if (withdrawal.merchant_id) {
            const notificationsService = new NotificationsService();
            await notificationsService.sendPushNotificationToMerchant(
                withdrawal.merchant_id,
                'Payout Approved & Sent',
                `Your withdrawal of ${formattedAmount} to ${bankName}${accountNumber ? ` (${accountNumber})` : ''} has been processed.`,
                {
                    type: 'withdrawal_approved',
                    withdrawalId: withdrawal.id,
                    amount: amountNum,
                }
            );
        }

        let storeName = withdrawal.store_name || 'your store';
        let targetEmail = withdrawal.email || '';
        let firstName = '';

        if (withdrawal.merchant_id) {
            const { data: store } = await supabase
                .from('merchants')
                .select('name, contact_email, user_id')
                .eq('id', withdrawal.merchant_id)
                .maybeSingle();
            if (store) {
                storeName = store.name || storeName;
                targetEmail = targetEmail || store.contact_email || '';
                if (store.user_id) {
                    const { data: user } = await supabase
                        .from('users')
                        .select('email, first_name')
                        .eq('id', store.user_id)
                        .maybeSingle();
                    if (user) {
                        targetEmail = user.email || targetEmail;
                        firstName = user.first_name || '';
                    }
                }
            }
        }

        if (targetEmail) {
            const emailService = new EmailService();
            const greetingName = firstName.trim() || storeName;
            const dateStr = new Date().toLocaleDateString('en-NG', {
                year: 'numeric',
                month: 'short',
                timeZone: LAGOS_TIMEZONE,
                day: 'numeric',
            });
            await emailService.sendEmail(
                targetEmail,
                `Payout Processed — ${formattedAmount} Sent`,
                `<p>Hello ${greetingName},</p>
                 <p>Your withdrawal request for <strong>${storeName}</strong> has been approved and processed.</p>
                 <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;">
                   <tr><td style="padding: 8px 0; color: #64748B;">Amount</td><td style="padding: 8px 0; text-align: right; font-weight: 700; color: #0F172A;">${formattedAmount}</td></tr>
                   <tr><td style="padding: 8px 0; color: #64748B;">Bank</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${bankName}</td></tr>
                   <tr><td style="padding: 8px 0; color: #64748B;">Account Number</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${accountNumber || '—'}</td></tr>
                   <tr><td style="padding: 8px 0; color: #64748B;">Account Name</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${accountName || '—'}</td></tr>
                   <tr><td style="padding: 8px 0; color: #64748B;">Date</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${dateStr}</td></tr>
                 </table>
                 <p style="color: #64748B; font-size: 13px;">Your store earnings balance has been updated accordingly.</p>`
            );
        }
    }

    async getCourierWithdrawals(filters: PaginationFilters) {
        const { from, to, page, limit } = buildPagination(filters.page, filters.limit);

        let query = supabase
            .from('courier_withdrawal_requests')
            .select('*', { count: 'exact' })
            .order('created_at', { ascending: false })
            .range(from, to);

        query = applyDateRange(query, filters.dateFrom, filters.dateTo);
        if (filters.status && filters.status !== 'all') {
            query = query.eq('status', filters.status.toLowerCase());
        }

        const res = await query;
        if (!res.error) {
            const rawRows = res.data || [];
            const userIds = Array.from(new Set(rawRows.map((r: any) => r.user_id).filter(Boolean)));
            const userMap: Record<string, any> = {};
            if (userIds.length > 0) {
                const { data: usersData } = await supabase
                    .from('users')
                    .select('id, first_name, last_name, phone, email')
                    .in('id', userIds);
                for (const u of usersData || []) {
                    userMap[u.id] = u;
                }
            }

            const enriched = rawRows.map((r: any) => {
                const u = r.user_id ? userMap[r.user_id] : null;
                const fullName = u
                    ? [u.first_name, u.last_name].filter(Boolean).join(' ').trim()
                    : '';
                return {
                    ...r,
                    name: fullName || r.account_name || 'Courier',
                    courier_name: fullName || r.account_name || 'Courier',
                    phone: u?.phone || r.phone || '—',
                    email: u?.email || null,
                };
            });

            const total = res.count || 0;
            return {
                success: true as const,
                data: enriched,
                pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 0 },
            };
        }

        return queryWithdrawTable('courier', filters);
    }

    async updateCourierWithdrawalStatus(
        id: string,
        status: string,
        reason?: string | null,
        actor?: AuditActor | null,
    ) {
        return this.decideWithdrawal('courier', id, status, reason, actor);
    }

    async notifyCourierWithdrawalApproved(withdrawal: any): Promise<void> {
        const amountNum = Number(withdrawal.amount || 0);
        const formattedAmount = `₦${amountNum.toLocaleString('en-NG', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        })}`;
        const bankName = withdrawal.bank_name || 'your bank account';
        const accountNumber = withdrawal.account_number || '';
        const accountName = withdrawal.account_name || '';

        if (withdrawal.courier_id) {
            const notificationsService = new NotificationsService();
            await notificationsService.sendPushNotificationToCourier(
                withdrawal.courier_id,
                'Payout Approved & Sent',
                `Your withdrawal of ${formattedAmount} to ${bankName}${accountNumber ? ` (${accountNumber})` : ''} has been processed.`,
                {
                    type: 'withdrawal_approved',
                    withdrawalId: withdrawal.id,
                    amount: amountNum,
                }
            );
        }

        if (withdrawal.user_id) {
            const { data: user } = await supabase
                .from('users')
                .select('email, first_name')
                .eq('id', withdrawal.user_id)
                .maybeSingle();

            if (user?.email) {
                const emailService = new EmailService();
                const greetingName = user.first_name?.trim() || accountName || 'Rider';
                const dateStr = new Date().toLocaleDateString('en-NG', {
                    year: 'numeric',
                    month: 'short',
                timeZone: LAGOS_TIMEZONE,
                    day: 'numeric',
                });
                await emailService.sendEmail(
                    user.email,
                    `Payout Processed — ${formattedAmount} Sent`,
                    `<p>Hello ${greetingName},</p>
                     <p>Your courier withdrawal request has been approved and processed.</p>
                     <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;">
                       <tr><td style="padding: 8px 0; color: #64748B;">Amount</td><td style="padding: 8px 0; text-align: right; font-weight: 700; color: #0F172A;">${formattedAmount}</td></tr>
                       <tr><td style="padding: 8px 0; color: #64748B;">Bank</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${bankName}</td></tr>
                       <tr><td style="padding: 8px 0; color: #64748B;">Account Number</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${accountNumber || '—'}</td></tr>
                       <tr><td style="padding: 8px 0; color: #64748B;">Account Name</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${accountName || '—'}</td></tr>
                       <tr><td style="padding: 8px 0; color: #64748B;">Date</td><td style="padding: 8px 0; text-align: right; color: #0F172A;">${dateStr}</td></tr>
                     </table>
                     <p style="color: #64748B; font-size: 13px;">Your courier earnings balance has been updated accordingly.</p>`
                );
            }
        }
    }

    async getStoreDisbursements(filters: PaginationFilters) {
        const { from, to, page, limit } = buildPagination(filters.page, filters.limit);

        let query = supabase
            .from('disbursements')
            .select('*', { count: 'exact' })
            .eq('type', 'store')
            .order('created_at', { ascending: false })
            .range(from, to);

        query = applyDateRange(query, filters.dateFrom, filters.dateTo);
        if (filters.status) query = query.eq('status', filters.status);

        const { data, error, count } = await query;

        if (error) {
            return emptyList('Disbursements table not available yet', page, limit);
        }

        const total = count || 0;
        return {
            success: true,
            data: data || [],
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
    }

    async getCourierDisbursements(filters: PaginationFilters) {
        const { from, to, page, limit } = buildPagination(filters.page, filters.limit);

        let query = supabase
            .from('disbursements')
            .select('*', { count: 'exact' })
            .eq('type', 'courier')
            .order('created_at', { ascending: false })
            .range(from, to);

        query = applyDateRange(query, filters.dateFrom, filters.dateTo);
        if (filters.status) query = query.eq('status', filters.status);

        const { data, error, count } = await query;

        if (error) {
            return emptyList('Disbursements table not available yet', page, limit);
        }

        const total = count || 0;
        return {
            success: true,
            data: data || [],
            pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
        };
    }

    async getCourierEarnings() {
        const { data: earnings, error } = await supabase
            .from('courier_earnings')
            .select(`
                *,
                courier:couriers(
                    id,
                    name,
                    user:users!couriers_user_id_fkey(first_name, last_name)
                )
            `)
            .order('created_at', { ascending: false })
            .limit(200);

        if (!error && earnings) {
            const mapped = (earnings || []).map((row: Record<string, unknown>) => {
                const courier = row.courier as Record<string, unknown> | undefined;
                const user = courier?.user as Record<string, unknown> | undefined;
                const courierName =
                    String(courier?.name || '') ||
                    `${user?.first_name || ''} ${user?.last_name || ''}`.trim() ||
                    'Courier';
                return {
                    ...row,
                    courier_name: courierName,
                    method: row.method ?? row.payment_method ?? null,
                    reference: row.reference ?? row.description ?? null,
                };
            });
            return { success: true, data: mapped };
        }

        const txResult = await supabase
            .from('transactions')
            .select('*')
            .or('source_type.eq.courier,type.eq.courier')
            .order('created_at', { ascending: false })
            .limit(200);

        if (!txResult.error && txResult.data) {
            return {
                success: true,
                data: txResult.data.map((row: Record<string, unknown>) => ({
                    ...row,
                    courier_name: row.source_name ?? row.collect_from ?? 'Courier',
                    method: row.note ?? row.type,
                    reference: row.reference ?? row.description,
                })),
            };
        }

        return { success: true, data: [] };
    }

    async createCourierEarning(body: Record<string, unknown>) {
        const courierId = String(body.courier_id || body.courierId || '').trim();
        const amount = num(body.amount);
        if (!courierId) return { success: false, message: 'courier_id is required', data: null };
        if (!amount && body.amount !== 0) return { success: false, message: 'amount is required', data: null };

        const payload: Record<string, unknown> = {
            courier_id: courierId,
            amount,
            method: body.method ?? null,
            reference: body.reference ?? body.ref ?? null,
            description: body.note ?? body.description ?? null,
        };
        for (const key of Object.keys(payload)) {
            if (payload[key] === null || payload[key] === undefined) delete payload[key];
        }

        const { data, error } = await supabase
            .from('courier_earnings')
            .insert([payload])
            .select('*')
            .maybeSingle();

        if (!error && data) {
            return { success: true, message: 'Courier earning recorded', data };
        }

        return this.createAccountTransaction({
            amount,
            type: 'credit',
            source_type: 'courier',
            source_name: courierId,
            reference: body.reference ?? body.ref,
            note: body.method,
            description: body.reference ?? body.ref,
        });
    }

    async getDayWiseReport(dateFrom?: string, dateTo?: string) {
        let query = supabase
            .from('orders')
            .select('total_price, delivery_fee, status, created_at, merchant_id, merchant:merchants!orders_merchant_id_fkey(type)')
            .eq('status', 'delivered');

        query = applyDateRange(query, dateFrom, dateTo);

        let { data, error } = await query;
        if (error) {
            let plain = supabase
                .from('orders')
                .select('total_price, delivery_fee, status, created_at')
                .eq('status', 'delivered');
            plain = applyDateRange(plain, dateFrom, dateTo);
            const fb = await plain;
            if (fb.error) return { success: false, message: fb.error.message, data: null };
            data = fb.data as typeof data;
        }

        const dayMap: Record<
            string,
            {
                date: string;
                orders: number;
                revenue: number;
                delivery_fees: number;
                gross: number;
                fee: number;
                net: number;
                module: string;
            }
        > = {};

        for (const order of data || []) {
            const row = order as Record<string, unknown>;
            // Group by the Lagos calendar day, not the UTC day, so late-evening orders land on the right date.
            const day = lagosDateKey(row.created_at as string) || 'unknown';
            const m = row.merchant as { type?: string } | null;
            const moduleLabel = merchantTypeLabel(m?.type);
            if (!dayMap[day]) {
                dayMap[day] = {
                    date: day,
                    orders: 0,
                    revenue: 0,
                    delivery_fees: 0,
                    gross: 0,
                    fee: 0,
                    net: 0,
                    module: moduleLabel,
                };
            }
            const revenue = orderTotal(row);
            const fee = orderDeliveryFee(row);
            dayMap[day].orders += 1;
            dayMap[day].revenue += revenue;
            dayMap[day].delivery_fees += fee;
            dayMap[day].gross += revenue;
            dayMap[day].fee += fee;
            dayMap[day].net += revenue - fee;
            // Keep module when all rows share one type; otherwise mark mixed
            if (dayMap[day].module !== moduleLabel && moduleLabel !== '—') {
                if (dayMap[day].module === '—') dayMap[day].module = moduleLabel;
                else dayMap[day].module = 'Mixed';
            }
        }

        return { success: true, data: Object.values(dayMap).sort((a, b) => a.date.localeCompare(b.date)) };
    }

    async getItemWiseReport(dateFrom?: string, dateTo?: string) {
        // Canonical order_items: product_id, quantity, price — join products for names.
        let query = supabase
            .from('order_items')
            .select(`
                product_id, quantity, price, created_at, order_id,
                product:products(
                    id, name, price, stock_quantity, merchant_id,
                    merchant:merchants(id, name, type)
                )
            `)
            .limit(5000);

        query = applyDateRange(query, dateFrom, dateTo);

        const { data, error } = await query;
        if (error) {
            // Fallback without nested merchant join / stock
            let plain = supabase
                .from('order_items')
                .select(`
                    product_id, quantity, price, created_at,
                    product:products(id, name, price, merchant_id)
                `)
                .limit(5000);
            plain = applyDateRange(plain, dateFrom, dateTo);
            const fb = await plain;
            if (fb.error) return { success: false, message: fb.error.message, data: null };

            return {
                success: true,
                data: this.aggregateItemRows(fb.data as Record<string, unknown>[]),
            };
        }

        return {
            success: true,
            data: this.aggregateItemRows((data || []) as Record<string, unknown>[]),
        };
    }

    private aggregateItemRows(items: Record<string, unknown>[]) {
        const itemMap: Record<
            string,
            {
                item_id: string;
                item_name: string;
                name: string;
                total_quantity: number;
                sell_count: number;
                sellCount: number;
                total_sales: number;
                total_sold: number;
                totalSold: number;
                price: number;
                store: string;
                store_name: string;
                module: string;
                stock: string;
                stock_quantity: string;
                total_discount: number;
                avg_ratings: string;
            }
        > = {};

        for (const item of items) {
            const product = item.product as Record<string, unknown> | null | undefined;
            const merchant = product?.merchant as { id?: string; name?: string; type?: string } | null | undefined;
            const key = String(item.product_id || product?.id || 'unknown');
            const name = String(product?.name || '—');
            const unitPrice = num(item.price ?? product?.price);
            const qty = num(item.quantity) || 0;
            const lineSales = unitPrice * qty;
            const storeName = String(merchant?.name || '—');
            const module = merchantTypeLabel(merchant?.type);
            const stock =
                product?.stock_quantity !== undefined && product?.stock_quantity !== null
                    ? String(product.stock_quantity)
                    : 'N/A';

            if (!itemMap[key]) {
                itemMap[key] = {
                    item_id: key,
                    item_name: name,
                    name,
                    total_quantity: 0,
                    sell_count: 0,
                    sellCount: 0,
                    total_sales: 0,
                    total_sold: 0,
                    totalSold: 0,
                    price: unitPrice,
                    store: storeName,
                    store_name: storeName,
                    module,
                    stock,
                    stock_quantity: stock,
                    total_discount: 0,
                    avg_ratings: '—',
                };
            }
            itemMap[key].total_quantity += qty;
            itemMap[key].sell_count += qty;
            itemMap[key].sellCount += qty;
            itemMap[key].total_sales += lineSales;
            itemMap[key].total_sold += lineSales;
            itemMap[key].totalSold += lineSales;
            // Prefer latest non-zero unit price
            if (unitPrice > 0) itemMap[key].price = unitPrice;
        }

        return Object.values(itemMap).map((r, i) => ({
            ...r,
            sl: i + 1,
            action: '',
        }));
    }

    async getStoreWiseReport(dateFrom?: string, dateTo?: string) {
        let query = supabase
            .from('orders')
            .select(`
                total_price, status, created_at, merchant_id,
                merchant:merchants!orders_merchant_id_fkey(id, name)
            `)
            .eq('status', 'delivered');

        query = applyDateRange(query, dateFrom, dateTo);

        const { data, error } = await query;
        if (error) {
            let plain = supabase
                .from('orders')
                .select('total_price, status, created_at, merchant_id')
                .eq('status', 'delivered');
            plain = applyDateRange(plain, dateFrom, dateTo);
            const fb = await plain;
            if (fb.error) return { success: false, message: fb.error.message, data: null };

            const storeMap: Record<
                string,
                {
                    store_id: string;
                    store: string;
                    store_name: string;
                    total_orders: number;
                    totalOrders: number;
                    total_revenue: number;
                    totalAmount: number;
                    sl: number;
                }
            > = {};
            for (const order of fb.data || []) {
                const row = order as Record<string, unknown>;
                const key = String(row.merchant_id || 'unknown');
                if (!storeMap[key]) {
                    storeMap[key] = {
                        store_id: key,
                        store: '—',
                        store_name: '—',
                        total_orders: 0,
                        totalOrders: 0,
                        total_revenue: 0,
                        totalAmount: 0,
                        sl: 0,
                    };
                }
                storeMap[key].total_orders += 1;
                storeMap[key].totalOrders += 1;
                const amt = orderTotal(row);
                storeMap[key].total_revenue += amt;
                storeMap[key].totalAmount += amt;
            }
            const rows = Object.values(storeMap).map((r, i) => ({ ...r, sl: i + 1, action: '' }));
            return { success: true, data: rows };
        }

        const storeMap: Record<
            string,
            {
                store_id: string;
                store: string;
                store_name: string;
                total_orders: number;
                totalOrders: number;
                total_revenue: number;
                totalAmount: number;
                sl: number;
            }
        > = {};
        for (const order of data || []) {
            const row = order as Record<string, unknown>;
            const m = row.merchant as { id?: string; name?: string } | null;
            const key = String(m?.id || row.merchant_id || 'unknown');
            const name = m?.name || '—';
            if (!storeMap[key]) {
                storeMap[key] = {
                    store_id: key,
                    store: name,
                    store_name: name,
                    total_orders: 0,
                    totalOrders: 0,
                    total_revenue: 0,
                    totalAmount: 0,
                    sl: 0,
                };
            }
            storeMap[key].total_orders += 1;
            storeMap[key].totalOrders += 1;
            const amt = orderTotal(row);
            storeMap[key].total_revenue += amt;
            storeMap[key].totalAmount += amt;
        }

        const rows = Object.values(storeMap).map((r, i) => ({ ...r, sl: i + 1, action: '' }));
        return { success: true, data: rows };
    }

    async getDisbursementReport() {
        const { data, error } = await supabase.from('disbursements').select('*');

        if (error) {
            return {
                success: true,
                data: [],
                message:
                    'Disbursement report is not available until disbursements are stored in the database.',
            };
        }

        return { success: true, data: data || [] };
    }

    // ── B1 report endpoints ──────────────────────────────────────────────

    async getOrderReport(dateFrom?: string, dateTo?: string) {
        try {
            let query = supabase
                .from('orders')
                .select(`
                    id, order_number, status, total_price, delivery_fee,
                    payment_status, payment_method, created_at, merchant_id,
                    merchant:merchants!orders_merchant_id_fkey(id, name, type)
                `)
                .order('created_at', { ascending: false })
                .limit(2000);

            query = applyDateRange(query, dateFrom, dateTo);

            const { data, error } = await query;
            if (error) {
                let plain = supabase
                    .from('orders')
                    .select('id, order_number, status, total_price, payment_status, created_at, merchant_id')
                    .order('created_at', { ascending: false })
                    .limit(2000);
                plain = applyDateRange(plain, dateFrom, dateTo);
                const fallback = await plain;
                if (fallback.error) {
                    return { success: false, message: fallback.error.message, data: null };
                }
                const rows = (fallback.data || []).map((o: Record<string, unknown>, i: number) => ({
                    sl: i + 1,
                    order_number: o.order_number ?? o.id,
                    orderId: o.order_number ?? o.id,
                    merchant: '—',
                    store: '—',
                    status: orderStatus(o),
                    total: orderTotal(o),
                    orderAmount: orderTotal(o),
                    tax: 0,
                    payment_status: o.payment_status ?? '—',
                    paymentStatus: o.payment_status ?? '—',
                    created_at: o.created_at,
                    customer: '—',
                    action: '',
                }));
                return { success: true, data: rows };
            }

            const rows = (data || []).map((o: Record<string, unknown>, i: number) => {
                const name = merchantName(o);
                return {
                    sl: i + 1,
                    order_number: o.order_number ?? o.id,
                    orderId: o.order_number ?? o.id,
                    merchant: name,
                    store: name,
                    status: orderStatus(o),
                    total: orderTotal(o),
                    orderAmount: orderTotal(o),
                    tax: orderTax(o),
                    payment_status: o.payment_status ?? '—',
                    paymentStatus: o.payment_status ?? '—',
                    created_at: o.created_at,
                    customer: '—',
                    action: '',
                };
            });
            return { success: true, data: rows };
        } catch (e: any) {
            return { success: false, message: e?.message || 'Failed to build order report', data: null };
        }
    }

    async getExpenseReport(dateFrom?: string, dateTo?: string) {
        try {
            let query = supabase
                .from('transactions')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(2000);

            query = applyDateRange(query, dateFrom, dateTo);

            const { data, error } = await query;
            if (error) {
                return emptyList('Transactions table not available for expense report');
            }

            const expenseLike = (row: Record<string, unknown>) => {
                const hay = [
                    row.type,
                    row.category,
                    row.transaction_type,
                    row.source_type,
                    row.note,
                    row.description,
                ]
                    .map((v) => String(v || '').toLowerCase())
                    .join(' ');
                return (
                    hay.includes('expense') ||
                    hay.includes('debit') ||
                    hay.includes('discount') ||
                    hay.includes('refund') ||
                    hay.includes('coupon')
                );
            };

            const filtered = (data || []).filter((r) => expenseLike(r as Record<string, unknown>));
            if (filtered.length === 0) {
                return emptyList(
                    'No ledger debit / expense-type transactions found. This report lists debit-style rows from the transactions ledger (not a dedicated expenses table).',
                );
            }

            const rows = filtered.map((raw, i) => {
                const r = raw as Record<string, unknown>;
                return {
                    sl: i + 1,
                    orderId: String(r.order_id ?? r.order_number ?? r.reference ?? r.id ?? '—'),
                    type: String(r.type ?? r.category ?? r.transaction_type ?? 'debit'),
                    amount: num(r.amount),
                    action: '',
                    created_at: r.created_at,
                };
            });
            return {
                success: true,
                data: rows,
                message: 'Showing ledger debits / expense-like transactions (not admin discount orders).',
            };
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build expense report');
        }
    }

    async getVendorWiseTaxesReport(dateFrom?: string, dateTo?: string) {
        return this.groupTaxesByMerchant({ dateFrom, dateTo, parcelOnly: false });
    }

    async getParcelWiseTaxesReport(dateFrom?: string, dateTo?: string) {
        return this.groupTaxesByMerchant({ dateFrom, dateTo, parcelOnly: true });
    }

    private async groupTaxesByMerchant(opts: {
        dateFrom?: string;
        dateTo?: string;
        parcelOnly: boolean;
        rentalOnly?: boolean;
    }) {
        try {
            // Live schema has no tax / module columns — select only known columns.
            let query = supabase
                .from('orders')
                .select(`
                    id, merchant_id, total_price, status, created_at,
                    merchant:merchants!orders_merchant_id_fkey(id, name, type)
                `)
                .order('created_at', { ascending: false })
                .limit(4000);

            query = applyDateRange(query, opts.dateFrom, opts.dateTo);

            let { data, error } = await query;
            if (error) {
                let plain = supabase
                    .from('orders')
                    .select('id, merchant_id, total_price, status, created_at')
                    .limit(4000);
                plain = applyDateRange(plain, opts.dateFrom, opts.dateTo);
                const fb = await plain;
                if (fb.error) {
                    return emptyList(fb.error.message || 'Orders table not available for tax report');
                }
                data = fb.data as typeof data;
            }

            const rows = (data || []) as Record<string, unknown>[];
            const filtered = rows.filter((o) => {
                const m = o.merchant as { type?: string } | null;
                const mType = String(m?.type || '').toLowerCase();
                const oType = String(o.type || o.module || '').toLowerCase();
                if (opts.parcelOnly) {
                    return mType.includes('parcel') || oType.includes('parcel');
                }
                if (opts.rentalOnly) {
                    return (
                        mType.includes('rental') ||
                        oType.includes('rental') ||
                        mType === 'services' ||
                        mType.includes('automotive')
                    );
                }
                return true;
            });

            if (opts.parcelOnly && filtered.length === 0) {
                return emptyList(
                    'No parcel orders found. Parcel filtering uses merchant type / order module; order tax columns are not stored yet so tax amounts will be 0 when data appears.',
                );
            }
            if (opts.rentalOnly && filtered.length === 0) {
                return emptyList(
                    'No rental orders found. Orders have no module/type column yet; link rental merchants or migrate orders.module to enable this report.',
                );
            }

            const map: Record<
                string,
                { merchant_id: string; vendor: string; tax_amount: number; total_amount: number; orders: number }
            > = {};

            let anyTax = false;
            for (const o of filtered) {
                const key = String(o.merchant_id || 'unknown');
                const name = merchantName(o);
                if (!map[key]) {
                    map[key] = {
                        merchant_id: key,
                        vendor: name,
                        tax_amount: 0,
                        total_amount: 0,
                        orders: 0,
                    };
                }
                const tax = orderTax(o);
                if (tax > 0) anyTax = true;
                map[key].tax_amount += tax;
                map[key].total_amount += orderTotal(o);
                map[key].orders += 1;
            }

            const result = Object.values(map).map((r, i) => ({
                sl: i + 1,
                vendor: r.vendor,
                parcel: r.vendor,
                provider: r.vendor,
                merchant_id: r.merchant_id,
                taxAmount: r.tax_amount,
                tax_amount: r.tax_amount,
                total_amount: r.total_amount,
                totalAmount: r.total_amount,
                orders: r.orders,
                action: '',
            }));

            return {
                success: true,
                data: result,
                ...(!anyTax
                    ? {
                          message:
                              'Order-level tax columns are not stored yet; tax amounts are 0. Totals still reflect order value.',
                      }
                    : {}),
            };
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build tax report');
        }
    }

    /**
     * Rental orders: prefer orders.module/type when present; else merchant type heuristic;
     * else empty with an honest message (no fake trips).
     */
    private async fetchRentalOrders(dateFrom?: string, dateTo?: string) {
        // Attempt 1: module / type columns (may be missing in live DB)
        let typed = supabase
            .from('orders')
            .select(`
                id, order_number, status, payment_status, total_price,
                created_at, merchant_id, type, module,
                merchant:merchants!orders_merchant_id_fkey(id, name, type)
            `)
            .or('type.eq.rental,module.eq.rental')
            .order('created_at', { ascending: false })
            .limit(2000);
        typed = applyDateRange(typed, dateFrom, dateTo);
        const typedResult = await typed;
        if (!typedResult.error) {
            return {
                rows: (typedResult.data || []) as Record<string, unknown>[],
                source: 'orders.module/type' as const,
            };
        }

        // Attempt 2: all orders + merchant join, filter rental-ish merchant types
        let joined = supabase
            .from('orders')
            .select(`
                id, order_number, status, payment_status, total_price,
                created_at, merchant_id,
                merchant:merchants!orders_merchant_id_fkey(id, name, type)
            `)
            .order('created_at', { ascending: false })
            .limit(4000);
        joined = applyDateRange(joined, dateFrom, dateTo);
        const joinedResult = await joined;
        if (joinedResult.error) {
            return {
                rows: [] as Record<string, unknown>[],
                source: 'none' as const,
                message:
                    'Rental orders not detectable (orders type/module columns missing and merchant join failed)',
            };
        }

        const rentalish = ((joinedResult.data || []) as Record<string, unknown>[]).filter((o) => {
            const m = o.merchant as { type?: string } | null;
            const t = String(m?.type || '').toLowerCase();
            return t.includes('rental') || t.includes('automotive') || t === 'services';
        });

        if (rentalish.length > 0) {
            return { rows: rentalish, source: 'merchant.type' as const };
        }

        return {
            rows: [],
            source: 'none' as const,
            message:
                'No rental orders found. Live orders have no module/type column; add orders.module or rental merchant types to enable rental reports.',
        };
    }

    private mapRentalOrderRows(
        data: Record<string, unknown>[],
        opts?: { labelAsRentalOrders?: boolean },
    ) {
        return data.map((o, i) => {
            const provider = merchantName(o);
            const amount = orderTotal(o);
            const id = o.order_number ?? o.id;
            return {
                sl: i + 1,
                trip_id: id,
                tripId: id,
                order_id: id,
                orderId: id,
                id: o.id,
                provider,
                provider_name: provider,
                amount,
                total_amount: amount,
                payment_status: o.payment_status ?? '—',
                paymentStatus: o.payment_status ?? '—',
                completed_amount: ['delivered', 'completed'].includes(orderStatus(o).toLowerCase())
                    ? amount
                    : 0,
                admin_earning: amount * 0.1,
                provider_earning: amount * 0.9,
                action: '',
                created_at: o.created_at,
                ...(opts?.labelAsRentalOrders ? { source_label: 'rental_order' } : {}),
            };
        });
    }

    async getRentalTransactionReport(dateFrom?: string, dateTo?: string) {
        try {
            const fetched = await this.fetchRentalOrders(dateFrom, dateTo);
            if (!fetched.rows.length) {
                return emptyList(fetched.message || 'No rental orders found');
            }
            return {
                success: true,
                data: this.mapRentalOrderRows(fetched.rows),
                message:
                    fetched.source === 'merchant.type'
                        ? 'Showing orders from rental-like merchant types (orders.module not available).'
                        : undefined,
            };
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build rental transaction report');
        }
    }

    async getRentalVehicleReport() {
        try {
            const vehicles = await getKvList('rental_vehicles');
            const providers = await getKvList('rental_providers');
            const providerName = (id: unknown) => {
                const p = providers.find((x) => String(x.id) === String(id));
                return p ? String(p.name || p.company || id) : '—';
            };

            if (vehicles.length === 0) {
                return emptyList(
                    'No rental vehicles in admin settings yet. Fleet data is stored in rental_vehicles KV (not a SQL vehicles table).',
                );
            }

            const rows = vehicles.map((r, i) => {
                const name = String(r.name ?? r.vehicle_name ?? r.model ?? r.registration_no ?? r.id ?? '—');
                const trips = num(r.trips ?? r.trip_count);
                const earning = num(r.earning ?? r.total_earning ?? r.earnings);
                return {
                    sl: i + 1,
                    vehicle: name,
                    vehicle_name: name,
                    provider: providerName(r.provider_id),
                    trips,
                    trip_count: trips,
                    earning,
                    total_earning: earning,
                    status: String(r.status ?? '—'),
                    action: '',
                };
            });
            return { success: true, data: rows };
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build vehicle report');
        }
    }

    async getRentalProviderWiseReport(dateFrom?: string, dateTo?: string) {
        try {
            const txn = await this.getRentalTransactionReport(dateFrom, dateTo);
            if (!txn.success || !Array.isArray(txn.data) || txn.data.length === 0) {
                return emptyList((txn as EmptyList).message || 'No rental provider data available');
            }

            const map: Record<string, { provider: string; total_amount: number; trips: number }> = {};
            for (const raw of txn.data as Record<string, unknown>[]) {
                const key = String(raw.provider ?? raw.provider_name ?? 'unknown');
                if (!map[key]) map[key] = { provider: key, total_amount: 0, trips: 0 };
                map[key].total_amount += num(raw.total_amount ?? raw.amount);
                map[key].trips += 1;
            }

            const rows = Object.values(map).map((r, i) => ({
                sl: i + 1,
                provider: r.provider,
                total_amount: r.total_amount,
                totalAmount: r.total_amount,
                trips: r.trips,
                total_trips: r.trips,
                totalTrips: r.trips,
                action: '',
            }));
            return {
                success: true,
                data: rows,
                message: (txn as { message?: string }).message,
            };
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build provider-wise report');
        }
    }

    async getRentalTripReport(dateFrom?: string, dateTo?: string) {
        try {
            // Prefer dedicated trips table when present
            let tripsQuery = supabase
                .from('trips')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(2000);
            tripsQuery = applyDateRange(tripsQuery, dateFrom, dateTo);
            const trips = await tripsQuery;

            if (!trips.error && trips.data) {
                const rows = trips.data.map((raw, i) => {
                    const r = raw as Record<string, unknown>;
                    return {
                        sl: i + 1,
                        trip_id: r.trip_number ?? r.id,
                        tripId: r.trip_number ?? r.id,
                        provider: String(r.provider_name ?? r.provider ?? r.merchant_name ?? '—'),
                        amount: num(r.amount ?? r.total_amount ?? r.fare ?? r.total_price),
                        total_amount: num(r.amount ?? r.total_amount ?? r.fare ?? r.total_price),
                        payment_status: r.payment_status ?? '—',
                        paymentStatus: r.payment_status ?? '—',
                        action: '',
                        created_at: r.created_at,
                    };
                });
                return { success: true, data: rows };
            }

            // Fallback: rental orders, clearly labeled as rental orders (not trips)
            const fetched = await this.fetchRentalOrders(dateFrom, dateTo);
            if (!fetched.rows.length) {
                return emptyList(
                    fetched.message ||
                        'No rental orders available for trip report (trips table not present).',
                );
            }
            return {
                success: true,
                data: this.mapRentalOrderRows(fetched.rows, { labelAsRentalOrders: true }),
                message:
                    'Showing rental orders (no trips table). Columns labeled Trip ID refer to order numbers.',
            };
        } catch (e: any) {
            return emptyList(e?.message || 'Failed to build trip report');
        }
    }

    async getRentalProviderWiseTaxesReport(dateFrom?: string, dateTo?: string) {
        return this.groupTaxesByMerchant({ dateFrom, dateTo, parcelOnly: false, rentalOnly: true });
    }
}
