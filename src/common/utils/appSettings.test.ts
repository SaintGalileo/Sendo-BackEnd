import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config/supabase', () => ({ supabase: {} }));

import { autoCancelMsFromSetting, DEFAULT_AUTO_CANCEL_MINS } from './appSettings';

describe('autoCancelMsFromSetting', () => {
    it('keeps the old 3 minute window when nothing is saved', () => {
        expect(autoCancelMsFromSetting(undefined)).toBe(DEFAULT_AUTO_CANCEL_MINS * 60_000);
        expect(autoCancelMsFromSetting(null)).toBe(180_000);
        expect(autoCancelMsFromSetting('')).toBe(180_000);
    });

    it('converts saved minutes to milliseconds', () => {
        expect(autoCancelMsFromSetting(10)).toBe(600_000);
        expect(autoCancelMsFromSetting('15')).toBe(900_000);
    });

    it('treats 0 as automatic cancelling switched off', () => {
        expect(autoCancelMsFromSetting(0)).toBeNull();
    });

    it('ignores nonsense and caps absurd values at a day', () => {
        expect(autoCancelMsFromSetting('abc')).toBe(180_000);
        expect(autoCancelMsFromSetting(-5)).toBe(180_000);
        expect(autoCancelMsFromSetting(99999)).toBe(24 * 60 * 60_000);
    });
});
