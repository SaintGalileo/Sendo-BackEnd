/** Pure KYC rules: officer routing, file type checks and inspection validation. */

export type OfficerAssignment = { state: string; officer_user_id: string };

export const DEFAULT_STATE_KEY = '*';

export function normalizeState(s: unknown): string {
    return String(s ?? '')
        .trim()
        .toLowerCase()
        .replace(/\s+state$/, '')
        .replace(/\s+/g, ' ');
}

/**
 * Choose the officer for a merchant's state. Officers covering that state are preferred, then the default pool.
 * Within a pool the officer with the fewest open cases is chosen; ties go to the lowest id so the result is stable.
 */
export function pickOfficer(
    state: unknown,
    mapping: OfficerAssignment[],
    openCases: Record<string, number>,
): string | null {
    const wanted = normalizeState(state);
    const pool = (rows: OfficerAssignment[]) =>
        [...new Set(rows.map((r) => r.officer_user_id))].sort((a, b) => {
            const diff = (openCases[a] || 0) - (openCases[b] || 0);
            return diff !== 0 ? diff : a < b ? -1 : 1;
        });

    const exact = wanted ? pool(mapping.filter((m) => normalizeState(m.state) === wanted)) : [];
    if (exact.length) return exact[0];
    const fallback = pool(mapping.filter((m) => m.state.trim() === DEFAULT_STATE_KEY));
    return fallback[0] ?? null;
}

export type KycFileType = { mime: string; ext: string };

/** Identify an upload by its first bytes. The client-supplied type is not trusted. */
export function detectKycFileType(buf: Buffer): KycFileType | null {
    if (buf.length < 12) return null;
    if (buf.slice(0, 4).toString('latin1') === '%PDF') return { mime: 'application/pdf', ext: 'pdf' };
    if (buf[0] === 0x89 && buf.slice(1, 4).toString('latin1') === 'PNG') return { mime: 'image/png', ext: 'png' };
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
    if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') {
        return { mime: 'image/webp', ext: 'webp' };
    }
    return null;
}

export const KYC_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const KYC_DOCUMENT_KINDS = ['id', 'cac', 'utility_bill', 'inspection_photo', 'other'] as const;
export type KycDocumentKind = (typeof KYC_DOCUMENT_KINDS)[number];

export function isKycDocumentKind(v: unknown): v is KycDocumentKind {
    return (KYC_DOCUMENT_KINDS as readonly string[]).includes(String(v));
}

export const INSPECTION_RESULTS = ['scheduled', 'completed', 'failed'] as const;
export type InspectionResult = (typeof INSPECTION_RESULTS)[number];

export type InspectionInput = {
    status: InspectionResult;
    date: string | null;
    address_confirmed: boolean | null;
    storefront_matches: boolean | null;
    latitude: number | null;
    longitude: number | null;
    notes: string | null;
};

const optionalBool = (v: unknown): boolean | null => (v === true || v === false ? v : null);
const optionalNum = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
};

export function validateInspection(raw: Record<string, unknown>): { ok: true; value: InspectionInput } | { ok: false; message: string } {
    const status = String(raw.status ?? raw.inspection_status ?? '').toLowerCase();
    if (!(INSPECTION_RESULTS as readonly string[]).includes(status)) {
        return { ok: false, message: 'Inspection status must be scheduled, completed or failed' };
    }

    const dateRaw = raw.date ?? raw.inspection_date;
    let date: string | null = null;
    if (dateRaw !== undefined && dateRaw !== null && dateRaw !== '') {
        date = String(dateRaw);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
            return { ok: false, message: 'Inspection date must be YYYY-MM-DD' };
        }
    }

    const latitude = optionalNum(raw.latitude ?? raw.inspection_latitude);
    const longitude = optionalNum(raw.longitude ?? raw.inspection_longitude);
    if (Number.isNaN(latitude) || (latitude !== null && (latitude < -90 || latitude > 90))) {
        return { ok: false, message: 'Latitude must be between -90 and 90' };
    }
    if (Number.isNaN(longitude) || (longitude !== null && (longitude < -180 || longitude > 180))) {
        return { ok: false, message: 'Longitude must be between -180 and 180' };
    }

    const notes = String(raw.notes ?? raw.inspection_notes ?? '').trim() || null;
    const addressConfirmed = optionalBool(raw.address_confirmed ?? raw.inspection_address_confirmed);
    const storefrontMatches = optionalBool(raw.storefront_matches ?? raw.inspection_storefront_matches);

    if (status !== 'scheduled') {
        if (!date) return { ok: false, message: 'Enter the date the inspection took place' };
        if (addressConfirmed === null || storefrontMatches === null) {
            return { ok: false, message: 'Say whether the address was confirmed and whether the storefront matches' };
        }
        if (!notes || notes.length < 3) return { ok: false, message: 'Add inspection notes (min 3 characters)' };
    }

    return {
        ok: true,
        value: {
            status: status as InspectionResult,
            date,
            address_confirmed: addressConfirmed,
            storefront_matches: storefrontMatches,
            latitude,
            longitude,
            notes,
        },
    };
}
/**
 * Verification of a merchant with a physical store waits for a completed inspection.
 * Returns the reason it is blocked, or null when verification may go ahead.
 * Merchants with no KYC submission, or no physical store, are never blocked.
 */
export function inspectionBlocksVerification(
    v: { has_physical_store?: boolean | null; inspection_status?: string | null } | null | undefined,
): string | null {
    if (!v || v.has_physical_store !== true) return null;
    const status = String(v.inspection_status || 'not_started');
    if (status === 'completed') return null;
    const label = status === 'not_started' ? 'not started' : status;
    return `The physical inspection is ${label}. Complete it on the KYC tab, or force-verify with a reason.`;
}
