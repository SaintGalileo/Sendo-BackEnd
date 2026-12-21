import { describe, expect, it } from 'vitest';
import {
    assertCanRequestWithdrawal,
    calendarDateKey,
    hasWithdrawalToday,
    spendableBalance,
} from './withdrawalHold';

const lagosNoon = new Date('2026-12-16T11:00:00.000Z'); // 12:00 WAT

describe('calendarDateKey', () => {
    it('uses the merchant timezone, not UTC', () => {
        const justAfterMidnightLagos = new Date('2026-12-15T23:30:00.000Z'); // 00:30 WAT on the 16th
        expect(calendarDateKey(justAfterMidnightLagos, 'Africa/Lagos')).toBe('2026-12-16');
        expect(calendarDateKey(justAfterMidnightLagos, 'UTC')).toBe('2026-12-15');
    });
});

describe('spendableBalance', () => {
    it('subtracts pending withdrawals and pending debit adjustments', () => {
        expect(spendableBalance(1000, 250, 100)).toBe(650);
        expect(spendableBalance(100, 250, 0)).toBe(0);
    });
});

describe('hasWithdrawalToday', () => {
    it('ignores rejected requests and counts pending, approved and paid', () => {
        const rows = [
            { created_at: '2026-12-16T08:00:00.000Z', status: 'rejected' },
            { created_at: '2026-12-15T20:00:00.000Z', status: 'paid' },
        ];
        expect(hasWithdrawalToday(rows, lagosNoon, 'Africa/Lagos')).toBe(false);
        rows.push({ created_at: '2026-12-16T09:00:00.000Z', status: 'pending' });
        expect(hasWithdrawalToday(rows, lagosNoon, 'Africa/Lagos')).toBe(true);
    });
});

describe('assertCanRequestWithdrawal', () => {
    const base = {
        storedBalance: 5000,
        now: lagosNoon,
        timeZone: 'Africa/Lagos',
        rows: [] as { created_at: string; status: string; amount: number }[],
    };

    it('allows a first request within the balance', () => {
        expect(() => assertCanRequestWithdrawal({ ...base, amount: 1000 })).not.toThrow();
    });

    it('blocks a second open request', () => {
        expect(() =>
            assertCanRequestWithdrawal({
                ...base,
                amount: 100,
                rows: [{ created_at: '2026-12-15T10:00:00.000Z', status: 'pending', amount: 50 }],
            }),
        ).toThrow(/waiting for approval/);
    });

    it('blocks a second non-rejected request on the same local day', () => {
        expect(() =>
            assertCanRequestWithdrawal({
                ...base,
                amount: 100,
                rows: [{ created_at: '2026-12-16T08:00:00.000Z', status: 'paid', amount: 50 }],
            }),
        ).toThrow(/one withdrawal per day/);
    });

    it('lets a rejected request be retried the same day', () => {
        expect(() =>
            assertCanRequestWithdrawal({
                ...base,
                amount: 100,
                rows: [{ created_at: '2026-12-16T08:00:00.000Z', status: 'rejected', amount: 50 }],
            }),
        ).not.toThrow();
    });

    it('blocks an amount above the held balance', () => {
        expect(() =>
            assertCanRequestWithdrawal({
                ...base,
                amount: 900,
                pendingDebitAdjustments: 200,
            }),
        ).not.toThrow();
        expect(() =>
            assertCanRequestWithdrawal({
                ...base,
                amount: 4900,
                pendingDebitAdjustments: 200,
            }),
        ).toThrow(/Insufficient/);
    });
});
