import { describe, expect, it } from 'vitest';
import {
    defaultServiceAreas,
    isValidTimezone,
    normalizeCategories,
    normalizeServiceAreas,
    normalizeStateName,
    parseFulfillmentMode,
} from './merchantLocation';

describe('normalizeStateName', () => {
    it('drops a trailing "State"', () => {
        expect(normalizeStateName('Lagos State')).toBe('Lagos');
        expect(normalizeStateName('  cross   river state ')).toBe('Cross River');
    });
    it('maps Abuja spellings to FCT', () => {
        expect(normalizeStateName('Federal Capital Territory')).toBe('FCT');
        expect(normalizeStateName('Abuja')).toBe('FCT');
    });
    it('keeps unknown states as typed and returns null for blanks', () => {
        expect(normalizeStateName('Narnia')).toBe('Narnia');
        expect(normalizeStateName('   ')).toBeNull();
        expect(normalizeStateName(undefined)).toBeNull();
    });
});

describe('service areas', () => {
    it('normalizes, drops incomplete entries and removes duplicates', () => {
        const out = normalizeServiceAreas([
            { state: 'Lagos State', city: 'Ikeja', area: 'GRA' },
            { state: 'Lagos', city: 'Ikeja', area: 'gra' },
            { state: 'Lagos' },
            null,
        ]);
        expect(out).toEqual([{ country: 'Nigeria', state: 'Lagos', city: 'Ikeja', area: 'GRA' }]);
    });
    it('builds a default from the merchant address', () => {
        expect(defaultServiceAreas({ state: 'Rivers', city: 'Port Harcourt' })).toEqual([
            { country: 'Nigeria', state: 'Rivers', city: 'Port Harcourt' },
        ]);
        expect(defaultServiceAreas({})).toEqual([]);
    });
});

describe('small parsers', () => {
    it('validates fulfillment modes', () => {
        expect(parseFulfillmentMode('Both')).toBe('both');
        expect(parseFulfillmentMode('drone')).toBeNull();
    });
    it('normalizes categories with a fallback and a cap of 10', () => {
        expect(normalizeCategories(['Bakery', 'bakery', ' Food '], 'x')).toEqual(['bakery', 'food']);
        expect(normalizeCategories([], 'Food_Restaurant')).toEqual(['food_restaurant']);
        expect(normalizeCategories(Array.from({ length: 14 }, (_, i) => `c${i}`))).toHaveLength(10);
    });
    it('checks IANA time zones', () => {
        expect(isValidTimezone('Africa/Lagos')).toBe(true);
        expect(isValidTimezone('Mars/Olympus')).toBe(false);
        expect(isValidTimezone('')).toBe(false);
    });
});
