import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMerchantAvailable } from './helpers';
import { lagosDateKey, lagosPeriodStartIso, resolveTimezone, zonedClock } from './lagosTime';

describe('lagosDateKey', () => {
    it('puts a late-evening UTC order on the next Lagos day', () => {
        expect(lagosDateKey('2026-12-04T22:59:59Z')).toBe('2026-12-04');
        expect(lagosDateKey('2026-12-04T23:00:00Z')).toBe('2026-12-05');
    });

    it('returns null for empty or invalid values', () => {
        expect(lagosDateKey(null)).toBeNull();
        expect(lagosDateKey('')).toBeNull();
        expect(lagosDateKey('not a date')).toBeNull();
    });
});

describe('lagosPeriodStartIso', () => {
    const now = new Date('2026-12-04T10:00:00Z');

    it('starts each period at midnight in Lagos, which is 23:00 UTC the day before', () => {
        expect(lagosPeriodStartIso('day', now)).toBe('2026-12-03T23:00:00.000Z');
        expect(lagosPeriodStartIso('last_7_days', now)).toBe('2026-11-27T23:00:00.000Z');
        expect(lagosPeriodStartIso('month', now)).toBe('2026-11-30T23:00:00.000Z');
        expect(lagosPeriodStartIso('year', now)).toBe('2025-12-31T23:00:00.000Z');
    });

    it('uses the Lagos date when UTC is still on the previous day', () => {
        // 23:30 UTC on 30 Nov is already 1 December in Lagos.
        expect(lagosPeriodStartIso('month', new Date('2026-11-30T23:30:00Z'))).toBe('2026-11-30T23:00:00.000Z');
    });
});

describe('resolveTimezone and zonedClock', () => {
    it('falls back to Lagos for an empty or unknown timezone', () => {
        expect(resolveTimezone(undefined)).toBe('Africa/Lagos');
        expect(resolveTimezone('Not/AZone')).toBe('Africa/Lagos');
        expect(resolveTimezone('UTC')).toBe('UTC');
    });

    it('reads the day and clock in the requested timezone', () => {
        const instant = new Date('2026-12-04T23:30:00Z'); // Friday in UTC
        expect(zonedClock(instant, 'Africa/Lagos')).toEqual({ dayName: 'Saturday', time: '00:30:00' });
        expect(zonedClock(instant, 'UTC')).toEqual({ dayName: 'Friday', time: '23:30:00' });
    });
});

describe('isMerchantAvailable uses merchant time, not server time', () => {
    afterEach(() => vi.useRealTimers());

    const store = { is_online: true, opening_time: '09:00', closing_time: '17:00' };

    it('is open at 09:30 in Lagos even though the server clock (UTC) reads 08:30', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-04T08:30:00Z'));
        expect(isMerchantAvailable(store)).toBe(true);
    });

    it('is closed at 17:30 in Lagos even though the server clock (UTC) reads 16:30', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-04T16:30:00Z'));
        expect(isMerchantAvailable(store)).toBe(false);
    });

    it('honours a merchant timezone when one is set', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-04T16:30:00Z'));
        expect(isMerchantAvailable({ ...store, timezone: 'UTC' })).toBe(true);
    });

    it('checks active days in the merchant timezone', () => {
        vi.useFakeTimers();
        // 23:30 UTC on Friday is already Saturday in Lagos.
        vi.setSystemTime(new Date('2026-12-04T23:30:00Z'));
        const open = { is_online: true, active_days: ['Saturday'] };
        expect(isMerchantAvailable(open)).toBe(true);
        expect(isMerchantAvailable({ ...open, timezone: 'UTC' })).toBe(false);
    });
});
