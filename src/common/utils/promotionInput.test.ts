import { describe, expect, it } from 'vitest';
import { normalizeDiscountType, parseBannerInput, parseCouponInput } from './promotionInput';

describe('parseCouponInput', () => {
    const valid = { code: ' welcome20 ', title: 'Welcome', discount_type: 'percent', discount_value: 20 };

    it('uppercases and trims the code on create', () => {
        const r = parseCouponInput(valid);
        expect(r.ok && r.value.code).toBe('WELCOME20');
    });

    it('rejects the zero-value coupon the old form created', () => {
        const r = parseCouponInput({ ...valid, discount_value: 0 });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.errors.discount_value).toBeTruthy();
    });

    it('rejects percentages above 100 but allows large fixed amounts', () => {
        expect(parseCouponInput({ ...valid, discount_value: 150 }).ok).toBe(false);
        expect(parseCouponInput({ ...valid, discount_type: 'fixed', discount_value: 1500 }).ok).toBe(true);
    });

    it('rejects bad codes', () => {
        expect(parseCouponInput({ ...valid, code: 'a b' }).ok).toBe(false);
        expect(parseCouponInput({ ...valid, code: 'ab' }).ok).toBe(false);
    });

    it('update validates only supplied fields and uses stored type for the percent cap', () => {
        const existing = { discount_type: 'percent', discount_value: 10 };
        expect(parseCouponInput({ is_active: false }, existing).ok).toBe(true);
        expect(parseCouponInput({ discount_value: 120 }, existing).ok).toBe(false);
        expect(parseCouponInput({}, existing).ok).toBe(false);
    });

    it('parses limits and expiry', () => {
        const r = parseCouponInput({ ...valid, max_uses: '50', usage_limit_per_user: null, expires_at: '2027-01-31' });
        expect(r.ok).toBe(true);
        if (r.ok) {
            expect(r.value.max_uses).toBe(50);
            expect(r.value.usage_limit_per_user).toBeNull();
            expect(r.value.expires_at).toMatch(/^2027-01-31/);
        }
        expect(parseCouponInput({ ...valid, max_uses: 0 }).ok).toBe(false);
        expect(parseCouponInput({ ...valid, expires_at: 'not a date' }).ok).toBe(false);
    });

    it('normalizes discount type aliases', () => {
        expect(normalizeDiscountType('Percentage')).toBe('percent');
        expect(normalizeDiscountType('flat')).toBe('fixed');
        expect(normalizeDiscountType('bogus')).toBeNull();
    });
});

describe('parseBannerInput', () => {
    it('requires title and image on create and applies defaults', () => {
        expect(parseBannerInput({ title: 'x' }, true).ok).toBe(false);
        const r = parseBannerInput({ title: 'Sale', image_url: 'https://cdn.example.com/a.png' }, true);
        expect(r.ok && r.value).toMatchObject({ zone: 'all', status: 'active', priority: 1 });
    });

    it('rejects unsafe links', () => {
        expect(parseBannerInput({ title: 'a', image_url: 'javascript:alert(1)' }, true).ok).toBe(false);
        expect(parseBannerInput({ url: 'javascript:alert(1)' }, false).ok).toBe(false);
        expect(parseBannerInput({ url: '/promo' }, false).ok).toBe(true);
    });

    it('validates status and priority on update', () => {
        expect(parseBannerInput({ status: 'paused' }, false).ok).toBe(false);
        expect(parseBannerInput({ priority: 0 }, false).ok).toBe(false);
        expect(parseBannerInput({ status: 'inactive', priority: 3 }, false).ok).toBe(true);
        expect(parseBannerInput({}, false).ok).toBe(false);
    });
});
