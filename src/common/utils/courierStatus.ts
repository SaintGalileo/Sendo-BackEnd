export const COURIER_STATUSES = [
    'pending_verification',
    'verified',
    'rejected',
    'suspended',
    'inactive',
] as const;

export type CourierStatus = (typeof COURIER_STATUSES)[number];

export function normalizeCourierStatus(raw: unknown): CourierStatus {
    const s = String(raw || 'pending_verification').trim().toLowerCase();
    if ((COURIER_STATUSES as readonly string[]).includes(s)) return s as CourierStatus;
    return 'pending_verification';
}

/** Only verified couriers may be assigned jobs or accept orders. */
export function courierCanAcceptJobs(status: unknown): boolean {
    return normalizeCourierStatus(status) === 'verified';
}

export function courierIsSuspended(status: unknown): boolean {
    return normalizeCourierStatus(status) === 'suspended';
}

export function courierAssignmentBlockedMessage(status: unknown): string | null {
    const normalized = normalizeCourierStatus(status);
    if (normalized === 'verified') return null;
    if (normalized === 'suspended') {
        return 'This courier is suspended and cannot be assigned orders';
    }
    if (normalized === 'rejected') {
        return 'This courier was denied and cannot be assigned orders';
    }
    if (normalized === 'inactive') {
        return 'This courier is inactive and cannot be assigned orders';
    }
    return 'This courier is not verified yet and cannot be assigned orders';
}