/** Pure rules for sending approved withdrawals through Paystack. No I/O so they can be tested alone. */

export type PayoutStatus = 'processing' | 'success' | 'failed' | 'reversed' | 'needs_otp' | 'unknown';

/** Automatic payouts are opt-in. Money only moves when this is explicitly set to "true". */
export function payoutsEnabled(env: Record<string, string | undefined> = process.env): boolean {
    return String(env.PAYSTACK_PAYOUTS_ENABLED || '').trim().toLowerCase() === 'true';
}

/**
 * Paystack references must be 16 to 50 characters of lowercase letters, digits, dash or underscore, and each transfer
 * needs a fresh one. The attempt number keeps a retry from colliding with a failed earlier attempt.
 */
export function payoutReference(withdrawalId: string, attempt: number): string {
    const id = String(withdrawalId).toLowerCase().replace(/[^a-z0-9-]/g, '');
    return `sendo-wd-${id}-${Math.min(Math.max(Math.floor(attempt), 1), 99)}`;
}

/** Map Paystack's transfer status onto ours. Anything unrecognised is treated as still in flight. */
export function mapTransferStatus(status: unknown): PayoutStatus {
    switch (String(status || '').toLowerCase()) {
        case 'success':
            return 'success';
        case 'failed':
        case 'rejected':
        case 'blocked':
        case 'abandoned':
            return 'failed';
        case 'reversed':
            return 'reversed';
        case 'otp':
            return 'needs_otp';
        default:
            return 'processing';
    }
}

/** A new transfer may be started only when nothing is in flight and nothing has already succeeded. */
export function canStartTransfer(row: { status?: string | null; payout_status?: string | null }): boolean {
    if (String(row.status || '').toLowerCase() !== 'approved') return false;
    const s = row.payout_status || null;
    return s === null || s === 'failed' || s === 'reversed' || s === 'needs_otp' || s === 'unknown';
}

export function hasBankDetails(row: { account_number?: string | null; bank_code?: string | null }): boolean {
    return Boolean(String(row.account_number || '').trim() && String(row.bank_code || '').trim());
}

export function toKobo(naira: number): number {
    return Math.round(Number(naira) * 100);
}

/** Recognise Paystack's "not enough balance" style failures so the admin gets a clear message. */
export function friendlyTransferError(message: string): string {
    const m = String(message || '').toLowerCase();
    if (m.includes('balance')) return 'Paystack balance is too low for this payout. Top up the balance, then retry.';
    if (m.includes('third party') || m.includes('starter business')) {
        return 'Paystack has not enabled transfers on this account yet. Contact Paystack, then retry.';
    }
    if (m.includes('otp')) return 'Paystack is asking for an OTP. Turn off transfer OTP in the Paystack dashboard settings, then retry.';
    return message || 'The transfer could not be started.';
}
