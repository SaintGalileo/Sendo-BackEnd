/**
 * Who must sign off a payout. Pure rules, no I/O, so they can be tested alone.
 *
 * A valid pair is either of these, and nothing else:
 * - Two different super admins, whether or not a city admin is assigned.
 * - One super admin and the city admin for the payee's state, when that state has one.
 *
 * Two city admins, a plain admin, or the same person twice are blocked. A state with no
 * city admin, or an unknown state, still needs two super admins.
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

/** A city admin only counts for their own state. An unknown state has no city admin. */
export function cityRequired(state: string | null, stateHasCityAdmin: boolean): boolean {
    return Boolean(state) && stateHasCityAdmin;
}

function isCityAdminFor(a: Approver, state: string | null): boolean {
    return Boolean(state) && a.cityStates.includes(normalizeStateKey(state));
}

export function checkSignoff(input: SignoffInput): SignoffResult {
    const label = input.state ? input.state : 'this payee';
    const required = cityRequired(input.state, input.stateHasCityAdmin);
    const a = input.approver;
    const aSuper = a.isSuperAdmin;
    const aCity = isCityAdminFor(a, input.state);

    if (!input.first) {
        if (required) {
            if (!aSuper && !aCity) {
                return { ok: false, message: `Only a super admin or the city admin for ${label} can approve this payout.` };
            }
            return { ok: true };
        }
        if (!aSuper) {
            return { ok: false, message: `Only a super admin can start approval for ${label}. Two super admins are needed.` };
        }
        return { ok: true };
    }

    const f = input.first;
    if (f.id === a.id) return { ok: false, message: 'The same person cannot approve twice.' };
    const fSuper = f.isSuperAdmin;
    const fCity = isCityAdminFor(f, input.state);

    if (!required) {
        if (fSuper && aSuper) return { ok: true };
        return { ok: false, message: `${label} has no city admin, so two super admins must approve this payout.` };
    }

    const bothSuper = fSuper && aSuper;
    const superAndCity = (fSuper && aCity) || (aSuper && fCity);
    if (bothSuper || superAndCity) return { ok: true };
    if (fSuper && !aSuper && !aCity) {
        return {
            ok: false,
            message: `A super admin has approved. Another super admin, or the city admin for ${label}, must give the second approval.`,
        };
    }
    if (fCity && !aSuper) {
        return { ok: false, message: `The city admin for ${label} has approved. A super admin must give the second approval.` };
    }
    return {
        ok: false,
        message: `This payout needs two super admins, or one super admin and the city admin for ${label}.`,
    };
}
