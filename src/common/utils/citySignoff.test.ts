import { describe, expect, it } from 'vitest';
import { checkSignoff, normalizeStateKey, type Approver } from './citySignoff';

const superAdmin: Approver = { id: 's1', isSuperAdmin: true, cityStates: [] };
const otherSuper: Approver = { id: 's2', isSuperAdmin: true, cityStates: [] };
const blessing: Approver = { id: 'b', isSuperAdmin: false, cityStates: [normalizeStateKey('Akwa Ibom')] };
const margaret: Approver = { id: 'm', isSuperAdmin: false, cityStates: [normalizeStateKey('Cross River')] };
const plainAdmin: Approver = { id: 'p', isSuperAdmin: false, cityStates: [] };

const uyo = { state: 'Akwa Ibom', stateHasCityAdmin: true };
const calabar = { state: 'Cross River State', stateHasCityAdmin: true };
const lagos = { state: 'Lagos', stateHasCityAdmin: false };
const unknown = { state: null, stateHasCityAdmin: false };

describe('normalizeStateKey', () => {
    it('ignores case, a trailing "State" and extra spaces', () => {
        expect(normalizeStateKey('  Cross   River State ')).toBe('cross river');
    });
});

describe('state with a city admin', () => {
    it("first approval: a super admin or that state's city admin may start", () => {
        expect(checkSignoff({ ...uyo, approver: superAdmin }).ok).toBe(true);
        expect(checkSignoff({ ...uyo, approver: blessing }).ok).toBe(true);
    });
    it("first approval: another state's city admin cannot start", () => {
        expect(checkSignoff({ ...uyo, approver: margaret }).ok).toBe(false);
    });
    it('first approval: a plain admin cannot start', () => {
        expect(checkSignoff({ ...uyo, approver: plainAdmin }).ok).toBe(false);
    });
    it('accepts super admin then the city admin, in either order', () => {
        expect(checkSignoff({ ...uyo, first: superAdmin, approver: blessing }).ok).toBe(true);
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
    it('blocks the same person approving twice', () => {
        expect(checkSignoff({ ...uyo, first: superAdmin, approver: superAdmin }).ok).toBe(false);
    });
});

describe('state without a city admin: two super admins', () => {
    it('first approval needs a super admin', () => {
        expect(checkSignoff({ ...lagos, approver: superAdmin }).ok).toBe(true);
        expect(checkSignoff({ ...lagos, approver: plainAdmin }).ok).toBe(false);
        expect(checkSignoff({ ...lagos, approver: blessing }).ok).toBe(false);
    });
    it('second approval must also be a super admin', () => {
        expect(checkSignoff({ ...lagos, first: superAdmin, approver: otherSuper }).ok).toBe(true);
        expect(checkSignoff({ ...lagos, first: superAdmin, approver: plainAdmin }).ok).toBe(false);
        expect(checkSignoff({ ...lagos, first: superAdmin, approver: blessing }).ok).toBe(false);
    });
    it('blocks the same super admin approving twice', () => {
        expect(checkSignoff({ ...lagos, first: superAdmin, approver: superAdmin }).ok).toBe(false);
    });
});

describe('unknown state: two super admins', () => {
    it('needs two different super admins', () => {
        expect(checkSignoff({ ...unknown, approver: superAdmin }).ok).toBe(true);
        expect(checkSignoff({ ...unknown, approver: margaret }).ok).toBe(false);
        expect(checkSignoff({ ...unknown, first: superAdmin, approver: otherSuper }).ok).toBe(true);
        expect(checkSignoff({ ...unknown, first: superAdmin, approver: margaret }).ok).toBe(false);
    });
});
