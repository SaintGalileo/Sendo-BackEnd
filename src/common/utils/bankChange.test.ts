import { describe, expect, it } from 'vitest';
import {
    BANK_COOLING_OFF_HOURS,
    canReviewBankChange,
    coolingOffUntil,
    hasAccount,
    isDueToApply,
    isOpenBankChange,
    maskAccountNumber,
    sameAccount,
} from './bankChange';

describe('bankChange rules', () => {
    it('detects whether an account is set', () => {
        expect(hasAccount({ account_number: ' 0123456789 ' })).toBe(true);
        expect(hasAccount({ account_number: '  ' })).toBe(false);
        expect(hasAccount(null)).toBe(false);
    });

    it('treats the same number at the same bank as the same account', () => {
        const a = { account_number: '0123456789', bank_code: '058', bank_name: 'GTBank' };
        expect(sameAccount(a, { ...a, account_name: 'Other' })).toBe(true);
        expect(sameAccount(a, { ...a, account_number: '0123456780' })).toBe(false);
        expect(sameAccount(a, { ...a, bank_code: '044' })).toBe(false);
        expect(sameAccount(a, null)).toBe(false);
    });

    it('falls back to bank name when there is no bank code', () => {
        const a = { account_number: '1', bank_name: 'Access' };
        expect(sameAccount(a, { account_number: '1', bank_name: 'access' })).toBe(true);
        expect(sameAccount(a, { account_number: '1', bank_name: 'Zenith' })).toBe(false);
    });

    it('adds the cooling-off period', () => {
        const from = new Date('2026-12-04T10:00:00Z');
        expect(coolingOffUntil(from).toISOString()).toBe(
            new Date(from.getTime() + BANK_COOLING_OFF_HOURS * 3600_000).toISOString(),
        );
    });

    it('stops a person approving their own request', () => {
        expect(canReviewBankChange('a', 'a')).toBe(false);
        expect(canReviewBankChange('a', 'b')).toBe(true);
        expect(canReviewBankChange(null, 'b')).toBe(true);
    });

    it('applies only approved changes whose cooling-off has ended', () => {
        const now = new Date('2026-12-05T12:00:00Z');
        expect(isDueToApply({ status: 'approved', cooling_off_until: '2026-12-05T11:00:00Z' }, now)).toBe(true);
        expect(isDueToApply({ status: 'approved', cooling_off_until: '2026-12-05T13:00:00Z' }, now)).toBe(false);
        expect(isDueToApply({ status: 'pending', cooling_off_until: null }, now)).toBe(false);
        expect(isDueToApply({ status: 'applied', cooling_off_until: '2026-12-01T00:00:00Z' }, now)).toBe(false);
    });

    it('counts pending and approved as open', () => {
        expect(isOpenBankChange('pending')).toBe(true);
        expect(isOpenBankChange('approved')).toBe(true);
        expect(isOpenBankChange('applied')).toBe(false);
        expect(isOpenBankChange('rejected')).toBe(false);
    });

    it('masks account numbers', () => {
        expect(maskAccountNumber('0123456789')).toBe('••••••6789');
        expect(maskAccountNumber('123')).toBe('123');
    });
});
