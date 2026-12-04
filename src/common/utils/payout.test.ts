import { describe, expect, it } from 'vitest';
import {
    canStartTransfer,
    friendlyTransferError,
    hasBankDetails,
    mapTransferStatus,
    payoutReference,
    payoutsEnabled,
    toKobo,
} from './payout';

describe('payout rules', () => {
    it('is off unless explicitly enabled', () => {
        expect(payoutsEnabled({})).toBe(false);
        expect(payoutsEnabled({ PAYSTACK_PAYOUTS_ENABLED: 'yes' })).toBe(false);
        expect(payoutsEnabled({ PAYSTACK_PAYOUTS_ENABLED: 'TRUE' })).toBe(true);
    });

    it('builds valid, unique references', () => {
        const id = '8F1C2A3B-1111-4222-8333-444455556666';
        const first = payoutReference(id, 1);
        expect(first).toBe('sendo-wd-8f1c2a3b-1111-4222-8333-444455556666-1');
        expect(first.length).toBeGreaterThanOrEqual(16);
        expect(first.length).toBeLessThanOrEqual(50);
        expect(first).toMatch(/^[a-z0-9_-]+$/);
        expect(payoutReference(id, 2)).not.toBe(first);
        expect(payoutReference(id, 500).length).toBeLessThanOrEqual(50);
    });

    it('maps Paystack transfer statuses', () => {
        expect(mapTransferStatus('success')).toBe('success');
        expect(mapTransferStatus('failed')).toBe('failed');
        expect(mapTransferStatus('REVERSED')).toBe('reversed');
        expect(mapTransferStatus('otp')).toBe('needs_otp');
        expect(mapTransferStatus('pending')).toBe('processing');
        expect(mapTransferStatus('received')).toBe('processing');
        expect(mapTransferStatus(undefined)).toBe('processing');
    });

    it('only starts a transfer for an approved request with nothing in flight or paid', () => {
        expect(canStartTransfer({ status: 'approved', payout_status: null })).toBe(true);
        expect(canStartTransfer({ status: 'approved', payout_status: 'failed' })).toBe(true);
        expect(canStartTransfer({ status: 'approved', payout_status: 'processing' })).toBe(false);
        expect(canStartTransfer({ status: 'approved', payout_status: 'success' })).toBe(false);
        expect(canStartTransfer({ status: 'pending', payout_status: null })).toBe(false);
        expect(canStartTransfer({ status: 'paid', payout_status: 'success' })).toBe(false);
    });

    it('needs account number and bank code', () => {
        expect(hasBankDetails({ account_number: '0123456789', bank_code: '058' })).toBe(true);
        expect(hasBankDetails({ account_number: '0123456789', bank_code: ' ' })).toBe(false);
        expect(hasBankDetails({})).toBe(false);
    });

    it('converts naira to whole kobo', () => {
        expect(toKobo(1500)).toBe(150000);
        expect(toKobo(10.1)).toBe(1010);
        expect(toKobo(0.29)).toBe(29);
    });

    it('explains common Paystack failures', () => {
        expect(friendlyTransferError('Your balance is not enough to fulfil this request')).toMatch(/Top up/);
        expect(friendlyTransferError('You cannot initiate third party payouts as a starter business')).toMatch(/not enabled transfers/);
        expect(friendlyTransferError('Something odd')).toBe('Something odd');
    });
});
