import { describe, expect, it } from 'vitest';
import {
    detectKycFileType,
    inspectionBlocksVerification,
    isKycDocumentKind,
    normalizeState,
    pickOfficer,
    validateInspection,
} from './kyc';

describe('kyc routing', () => {
    const mapping = [
        { state: 'Lagos', officer_user_id: 'b' },
        { state: 'lagos state', officer_user_id: 'a' },
        { state: 'Rivers', officer_user_id: 'c' },
        { state: '*', officer_user_id: 'z' },
    ];

    it('normalizes state names', () => {
        expect(normalizeState('  Lagos State ')).toBe('lagos');
        expect(normalizeState('Akwa  Ibom')).toBe('akwa ibom');
    });

    it('prefers officers covering the state, then the one with fewest cases', () => {
        expect(pickOfficer('Lagos', mapping, { a: 3, b: 1 })).toBe('b');
        expect(pickOfficer('Lagos', mapping, {})).toBe('a');
        expect(pickOfficer('Rivers', mapping, {})).toBe('c');
    });

    it('falls back to the default pool, then to nobody', () => {
        expect(pickOfficer('Edo', mapping, {})).toBe('z');
        expect(pickOfficer('Edo', mapping.slice(0, 3), {})).toBeNull();
        expect(pickOfficer(null, mapping, {})).toBe('z');
    });
});

describe('kyc file types', () => {
    const pad = (head: number[]) => Buffer.concat([Buffer.from(head), Buffer.alloc(20)]);
    it('recognizes pdf, png, jpeg and webp by signature', () => {
        expect(detectKycFileType(Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(20)]))?.ext).toBe('pdf');
        expect(detectKycFileType(pad([0x89, 0x50, 0x4e, 0x47]))?.ext).toBe('png');
        expect(detectKycFileType(pad([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe('jpg');
        const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
        expect(detectKycFileType(webp)?.ext).toBe('webp');
    });
    it('rejects everything else', () => {
        expect(detectKycFileType(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
        expect(detectKycFileType(Buffer.alloc(4))).toBeNull();
    });
    it('knows the document kinds', () => {
        expect(isKycDocumentKind('cac')).toBe(true);
        expect(isKycDocumentKind('selfie')).toBe(false);
    });
});

describe('inspection validation', () => {
    it('lets an inspection be scheduled with just a status', () => {
        expect(validateInspection({ status: 'scheduled' }).ok).toBe(true);
    });

    it('requires the findings once inspected', () => {
        expect(validateInspection({ status: 'completed' }).ok).toBe(false);
        expect(validateInspection({ status: 'completed', date: '2026-12-04' }).ok).toBe(false);
        const ok = validateInspection({
            status: 'completed',
            date: '2026-12-04',
            address_confirmed: true,
            storefront_matches: false,
            notes: 'Shop is a different colour',
            latitude: 6.5,
            longitude: 3.3,
        });
        expect(ok.ok).toBe(true);
    });

    it('rejects bad values', () => {
        expect(validateInspection({ status: 'maybe' }).ok).toBe(false);
        expect(validateInspection({ status: 'scheduled', date: '04/12/2026' }).ok).toBe(false);
        expect(validateInspection({ status: 'scheduled', latitude: 120 }).ok).toBe(false);
        expect(validateInspection({ status: 'scheduled', longitude: 'abc' }).ok).toBe(false);
    });
});
describe('inspection gate on verification', () => {
    it('never blocks merchants without a KYC record or physical store', () => {
        expect(inspectionBlocksVerification(null)).toBeNull();
        expect(inspectionBlocksVerification({ has_physical_store: false, inspection_status: 'not_started' })).toBeNull();
        expect(inspectionBlocksVerification({ has_physical_store: null, inspection_status: 'not_started' })).toBeNull();
    });
    it('blocks a physical store until the inspection is completed', () => {
        expect(inspectionBlocksVerification({ has_physical_store: true, inspection_status: 'not_started' })).toMatch(/not started/);
        expect(inspectionBlocksVerification({ has_physical_store: true, inspection_status: 'scheduled' })).toMatch(/scheduled/);
        expect(inspectionBlocksVerification({ has_physical_store: true, inspection_status: 'failed' })).toMatch(/failed/);
        expect(inspectionBlocksVerification({ has_physical_store: true, inspection_status: 'completed' })).toBeNull();
    });
});
