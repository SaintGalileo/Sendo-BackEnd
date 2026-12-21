import { describe, expect, it } from 'vitest';
import { awaitingSecondApproval, decideApproval } from './twoPersonApproval';

describe('decideApproval', () => {
    it('first approval on a fresh pending request', () => {
        expect(decideApproval({ status: 'pending' }, 'a')).toEqual({ action: 'first' });
        expect(decideApproval({ status: null }, 'a')).toEqual({ action: 'first' });
    });

    it('blocks the first approver from approving again (self-approval)', () => {
        const d = decideApproval({ status: 'pending', first_approved_by: 'a' }, 'a');
        expect(d.action).toBe('blocked');
        if (d.action === 'blocked') expect(d.code).toBe('self_approval');
    });

    it('lets a different approver give the second approval', () => {
        expect(decideApproval({ status: 'pending', first_approved_by: 'a' }, 'b')).toEqual({ action: 'second' });
    });

    it('is idempotent once approved or paid', () => {
        expect(decideApproval({ status: 'approved', first_approved_by: 'a', second_approved_by: 'b' }, 'c').action).toBe('already_complete');
        expect(decideApproval({ status: 'paid' }, 'c').action).toBe('already_complete');
    });

    it('does not approve rejected requests', () => {
        const d = decideApproval({ status: 'rejected' }, 'a');
        expect(d.action).toBe('blocked');
    });
});

describe('awaitingSecondApproval', () => {
    it('flags only pending requests with one approval', () => {
        expect(awaitingSecondApproval({ status: 'pending', first_approved_by: 'a' })).toBe(true);
        expect(awaitingSecondApproval({ status: 'pending' })).toBe(false);
        expect(awaitingSecondApproval({ status: 'approved', first_approved_by: 'a', second_approved_by: 'b' })).toBe(false);
    });
});
