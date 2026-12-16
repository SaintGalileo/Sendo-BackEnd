import { resolveTimezone } from './lagosTime';

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Statuses that free the one-per-day slot so a denial can be retried. */
const SLOT_FREE = new Set(['rejected', 'denied', 'cancel', 'cancelled']);

export function usesDailyWithdrawalSlot(status: unknown): boolean {
    return !SLOT_FREE.has(String(status ?? '').toLowerCase());
}

export function isPendingWithdrawal(status: unknown): boolean {
    return String(status ?? '').toLowerCase() === 'pending';
}

/** Calendar date (YYYY-MM-DD) of an instant in a timezone. Unknown zones fall back to Africa/Lagos. */
export function calendarDateKey(instant: Date, timeZone?: string | null): string {
    const zone = resolveTimezone(timeZone);
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(instant);
    const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

export type WithdrawalSlotRow = { created_at?: string | null; status?: string | null; amount?: unknown };

/** Spendable balance is the stored balance minus holds. It is never negative. */
export function spendableBalance(stored: number, pendingWithdrawals: number, pendingDebitAdjustments = 0): number {
    const storedN = Number(stored) || 0;
    const pendingN = Math.max(0, Number(pendingWithdrawals) || 0);
    const debitN = Math.max(0, Number(pendingDebitAdjustments) || 0);
    return round2(Math.max(0, storedN - pendingN - debitN));
}

export function sumPendingWithdrawals(rows: WithdrawalSlotRow[]): number {
    return round2(
        rows.reduce((sum, row) => (isPendingWithdrawal(row.status) ? sum + (Number(row.amount) || 0) : sum), 0),
    );
}

export function hasOpenWithdrawal(rows: WithdrawalSlotRow[]): boolean {
    return rows.some((row) => isPendingWithdrawal(row.status));
}

export function hasWithdrawalToday(rows: WithdrawalSlotRow[], now: Date, timeZone?: string | null): boolean {
    const today = calendarDateKey(now, timeZone);
    return rows.some((row) => {
        if (!usesDailyWithdrawalSlot(row.status) || !row.created_at) return false;
        const created = new Date(row.created_at);
        if (Number.isNaN(created.getTime())) return false;
        return calendarDateKey(created, timeZone) === today;
    });
}

/**
 * Throws when a new withdrawal would duplicate an open request, reuse today's slot,
 * or exceed the spendable balance. Rejected requests do not use the day.
 */
export function assertCanRequestWithdrawal(input: {
    amount: number;
    storedBalance: number;
    rows: WithdrawalSlotRow[];
    pendingDebitAdjustments?: number;
    now?: Date;
    timeZone?: string | null;
}): void {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
        throw new Error('Enter an amount greater than zero.');
    }
    if (hasOpenWithdrawal(input.rows)) {
        throw new Error('You already have a withdrawal waiting for approval. Wait until it is paid or rejected before requesting another.');
    }
    const now = input.now ?? new Date();
    if (hasWithdrawalToday(input.rows, now, input.timeZone)) {
        throw new Error('You can request one withdrawal per day. Try again tomorrow.');
    }
    const pending = sumPendingWithdrawals(input.rows);
    const available = spendableBalance(input.storedBalance, pending, input.pendingDebitAdjustments ?? 0);
    if (amount > available) {
        throw new Error(`Insufficient wallet balance. Available balance: ₦${available.toLocaleString()}`);
    }
}
