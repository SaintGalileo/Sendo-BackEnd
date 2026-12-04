import { describe, expect, it } from 'vitest';
import { checkSignoff, normalizeStateKey, type Approver } from './citySignoff';

const superAdmin: Approver = { id: 's1', isSuperAdmin: true, cityStates: [] };
const otherSuper: Approver = { id: 's2', isSuperAdmin: true, cityStates: [] };
const blessing: Approver = { id: 'b', isSuperAdmin: false, cityStates: [normalizeStateKey('Akwa Ibom')] };
const margaret: Approver = { id: 'm', isSuperAdmin: false, cityStates: [normalizeStateKey('Cross River')] };
const plainAdmin: Approver = { id: 'p', isSuperAdmin: false, cityStates: [] };

const uyo = { state: 'Akwa Ibom', stateHasCityAdmin: true };
const calabar = { state: 'Cross River State', stateHasCityAdmin: true };

describe('normalizeStateKey', () => {
    it('ignores case, a trailing "State" and extra spaces', () => {
        expect(normalizeStateKey('  Cross   River State ')).toBe('cross river');
    });
});

describe('first approval', () => {
    it('lets a super admin start', () => {
        expect(checkSignoff({ ...uyo, approver: superAdmin }).ok).toBe(true);
    });
    it("lets the state's city admin start", () => {
        expect(checkSignoff({ ...uyo, approver: blessing }).ok).toBe(true);
    });
    it("blocks another state's city admin", () => {
        expect(checkSignoff({ ...uyo, approver: margaret }).ok).toBe(false);
    });
    it('blocks an admin who is neither', () => {
        const r = checkSignoff({ ...uyo, approver: plainAdmin });
        expect(r.ok).toBe(false);
    });
});

describe('second approval, state with a city admin', () => {
    it('accepts super admin then the city admin', () => {
        expect(checkSignoff({ ...uyo, first: superAdmin, approver: blessing }).ok).toBe(true);
    });
    it('accepts the city admin then a super admin', () => {
        expect(checkSignoff({ ...calabar, first: margaret, approver: superAdmin }).ok).toBe(true);
    });
    it('rejects two super admins', () => {
        const r = checkSignoff({ ...uyo, first: superAdmin, approver: otherSuper });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.message).toContain('city admin');
    });
    it('rejects the wrong state city admin as second approver', () => {
        expect(checkSignoff({ ...uyo, first: superAdmin, approver: margaret }).ok).toBe(false);
    });
    it('rejects a plain admin after the city admin', () => {
        const r = checkSignoff({ ...uyo, first: blessing, approver: plainAdmin });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.message).toContain('super admin');
    });
    it('lets a person who is both super admin and city admin pair with another super admin or city admin', () => {
        const superAndCity: Approver = { id: 'sc', isSuperAdmin: true, cityStates: [normalizeStateKey('Akwa Ibom')] };
        expect(checkSignoff({ ...uyo, first: superAndCity, approver: otherSuper }).ok).toBe(true);
        expect(checkSignoff({ ...uyo, first: superAndCity, approver: blessing }).ok).toBe(true);
        expect(checkSignoff({ ...uyo, first: superAndCity, approver: plainAdmin }).ok).toBe(false);
    });
});

describe('state without a city admin', () => {
    const lagos = { state: 'Lagos', stateHasCityAdmin: false };
    it('lets anyone start', () => {
        expect(checkSignoff({ ...lagos, approver: plainAdmin }).ok).toBe(true);
    });
    it('needs a super admin in the pair', () => {
        expect(checkSignoff({ ...lagos, first: plainAdmin, approver: superAdmin }).ok).toBe(true);
        expect(checkSignoff({ ...lagos, first: plainAdmin, approver: blessing }).ok).toBe(false);
    });
});

describe('unknown state', () => {
    const unknown = { state: null, stateHasCityAdmin: false };
    it('needs any city admin plus a super admin', () => {
        expect(checkSignoff({ ...unknown, first: superAdmin, approver: margaret }).ok).toBe(true);
        expect(checkSignoff({ ...unknown, first: superAdmin, approver: plainAdmin }).ok).toBe(false);
        expect(checkSignoff({ ...unknown, approver: plainAdmin }).ok).toBe(false);
    });
});
