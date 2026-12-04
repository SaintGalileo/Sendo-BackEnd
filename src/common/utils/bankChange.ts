/** Pure rules for payout bank account changes. No I/O here so the rules can be tested on their own. */

/** An approved change waits this long before it replaces the account used for payouts. */
export const BANK_COOLING_OFF_HOURS = 24;

export type BankDetails = {
    bank_name?: string | null;
    bank_code?: string | null;
    account_number?: string | null;
    account_name?: string | null;
};

const clean = (v: unknown) => String(v ?? '').trim();

export function hasAccount(d: BankDetails | null | undefined): boolean {
    return clean(d?.account_number).length > 0;
}

/** Two details are the same account when the account number and bank match. Names are display text. */
export function sameAccount(a: BankDetails | null | undefined, b: BankDetails | null | undefined): boolean {
    if (!hasAccount(a) || !hasAccount(b)) return false;
    return (
        clean(a!.account_number) === clean(b!.account_number) &&
        clean(a!.bank_code).toLowerCase() === clean(b!.bank_code).toLowerCase() &&
        (clean(a!.bank_code) !== '' || clean(a!.bank_name).toLowerCase() === clean(b!.bank_name).toLowerCase())
    );
}

export function coolingOffUntil(from: Date, hours = BANK_COOLING_OFF_HOURS): Date {
    return new Date(from.getTime() + hours * 60 * 60 * 1000);
}

/** The person who asked for a change cannot be the one who approves it. */
export function canReviewBankChange(requestedBy: string | null | undefined, reviewer: string): boolean {
    return !requestedBy || requestedBy !== reviewer;
}

export function isDueToApply(change: { status: string; cooling_off_until?: string | null }, now: Date): boolean {
    if (change.status !== 'approved' || !change.cooling_off_until) return false;
    return new Date(change.cooling_off_until).getTime() <= now.getTime();
}

/** A change that is still in review or cooling off. Payouts to this payee wait until it resolves. */
export function isOpenBankChange(status: string): boolean {
    return status === 'pending' || status === 'approved';
}

export function maskAccountNumber(n: string | null | undefined): string {
    const s = clean(n);
    return s.length <= 4 ? s : `${'•'.repeat(s.length - 4)}${s.slice(-4)}`;
}
