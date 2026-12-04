/**
 * Who must sign off a payout. Every payout needs two different people: a super admin, and the city admin for the
 * payee's state (the person on the ground). Pure rules, no I/O, so they can be tested alone.
 *
 * - State known and it has a city admin assigned: one approver must be a super admin and the other that city admin.
 * - State known but no city admin is assigned to it: a super admin must be one of the two (the other can be any
 *   finance approver).
 * - State unknown: treated as needing any city admin plus a super admin, so it is never easier than a known state.
 */

export type Approver = {
    id: string;
    isSuperAdmin: boolean;
    /** States this person is city admin for, normalised with normalizeStateKey. */
    cityStates: string[];
};

export function normalizeStateKey(s: unknown): string {
    return String(s ?? '')
        .trim()
        .toLowerCase()
        .replace(/\s+state$/, '')
        .replace(/\s+/g, ' ');
}

export type SignoffInput = {
    /** The payee's state, or null when it cannot be determined. */
    state: string | null;
    /** True when at least one city admin is assigned to that state. */
    stateHasCityAdmin: boolean;
    /** The first approver, when this is the second approval. */
    first?: Approver | null;
    approver: Approver;
};

export type SignoffResult = { ok: true } | { ok: false; message: string };

function isCityAdminFor(a: Approver, state: string | null): boolean {
    if (!state) return a.cityStates.length > 0;
    return a.cityStates.includes(normalizeStateKey(state));
}

export function cityRequired(state: string | null, stateHasCityAdmin: boolean): boolean {
    return state ? stateHasCityAdmin : true;
}

export function checkSignoff(input: SignoffInput): SignoffResult {
    const label = input.state ? input.state : 'this payee';
    const required = cityRequired(input.state, input.stateHasCityAdmin);
    const a = input.approver;
    const aSuper = a.isSuperAdmin;
    const aCity = isCityAdminFor(a, input.state);

    if (!input.first) {
        // First approval: the approver must be able to be part of a valid pair.
        if (required && !aSuper && !aCity) {
            return {
                ok: false,
                message: `Only a super admin or the city admin for ${label} can approve this payout.`,
            };
        }
        return { ok: true };
    }

    const f = input.first;
    const fSuper = f.isSuperAdmin;
    const fCity = isCityAdminFor(f, input.state);
    const valid = required ? (fSuper && aCity) || (aSuper && fCity) : fSuper || aSuper;
    if (valid) return { ok: true };

    if (!required) {
        return { ok: false, message: 'A super admin must sign off this payout. Neither approver is a super admin.' };
    }
    if (fSuper && !aCity) {
        return { ok: false, message: `A super admin has approved. The city admin for ${label} must give the second approval.` };
    }
    if (fCity && !aSuper) {
        return { ok: false, message: `The city admin for ${label} has approved. A super admin must give the second approval.` };
    }
    return { ok: false, message: `This payout needs one super admin and the city admin for ${label}.` };
}
