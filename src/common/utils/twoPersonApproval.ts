/**
 * Two-person rule for payouts: one finance user records the first approval, a DIFFERENT user
 * records the second, and only then is money released. Pure logic so it can be unit tested.
 */

export type ApprovalState = {
    status?: string | null;
    first_approved_by?: string | null;
    second_approved_by?: string | null;
};

export type ApprovalDecision =
    | { action: 'first' }
    | { action: 'second' }
    | { action: 'already_complete' }
    | { action: 'blocked'; code: 'self_approval' | 'duplicate_first' | 'not_pending'; message: string };

const COMPLETE_STATUSES = ['approved', 'paid'];

export function isComplete(state: ApprovalState): boolean {
    return COMPLETE_STATUSES.includes(String(state.status || '').toLowerCase());
}

export function decideApproval(state: ApprovalState, actorId: string): ApprovalDecision {
    const status = String(state.status || '').toLowerCase();

    if (isComplete(state)) return { action: 'already_complete' };

    if (status && status !== 'pending') {
        return {
            action: 'blocked',
            code: 'not_pending',
            message: `This request is ${status} and can no longer be approved`,
        };
    }

    if (!state.first_approved_by) return { action: 'first' };

    if (state.first_approved_by === actorId) {
        return {
            action: 'blocked',
            code: 'self_approval',
            message: 'You recorded the first approval. A different finance approver must give the second approval.',
        };
    }

    return { action: 'second' };
}

/** A pending request that already has its first approval, for "waiting on second approver" badges. */
export function awaitingSecondApproval(state: ApprovalState): boolean {
    return !isComplete(state) && String(state.status || 'pending').toLowerCase() === 'pending' && Boolean(state.first_approved_by) && !state.second_approved_by;
}
