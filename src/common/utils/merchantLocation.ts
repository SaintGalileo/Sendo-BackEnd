import axios from 'axios';
import { NIGERIA_COUNTRY, NIGERIA_STATES, type ServiceArea } from '../data/nigeriaLocations';

/**
 * Canonical state name: trims, collapses spaces, drops a trailing " State"
 * ("Lagos State" -> "Lagos") and maps the usual Abuja spellings to "FCT",
 * then snaps to the spelling in the shared state list when it matches.
 */
export function normalizeStateName(raw: unknown): string | null {
    let value = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!value) return null;
    value = value.replace(/\s+state$/i, '').trim();
    if (/^(federal capital territory|f\.?c\.?t\.?|abuja)$/i.test(value)) return 'FCT';
    const known = NIGERIA_STATES.find((s) => s.state.toLowerCase() === value.toLowerCase());
    return known ? known.state : value;
}

function cleanText(raw: unknown): string | null {
    const value = String(raw ?? '').replace(/\s+/g, ' ').trim();
    return value || null;
}

/** Keeps only complete {state, city} entries, normalizes them and removes duplicates. */
export function normalizeServiceAreas(raw: unknown): ServiceArea[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: ServiceArea[] = [];
    for (const item of raw) {
        const state = normalizeStateName(item?.state);
        const city = cleanText(item?.city);
        if (!state || !city) continue;
        const area = cleanText(item?.area);
        const key = `${state}|${city}|${area ?? ''}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            country: cleanText(item?.country) || NIGERIA_COUNTRY,
            state,
            city,
            ...(area ? { area } : {}),
        });
    }
    return out;
}

/** The service area implied by a merchant's own address, used when none is supplied. */
export function defaultServiceAreas(location: {
    state?: string | null;
    city?: string | null;
    area?: string | null;
    country?: string | null;
}): ServiceArea[] {
    return normalizeServiceAreas([
        {
            country: location.country || NIGERIA_COUNTRY,
            state: location.state,
            city: location.city,
            area: location.area,
        },
    ]);
}

export const FULFILLMENT_MODES = ['pickup', 'delivery', 'both'] as const;
export type FulfillmentMode = (typeof FULFILLMENT_MODES)[number];

export function parseFulfillmentMode(raw: unknown): FulfillmentMode | null {
    const mode = String(raw ?? '').trim().toLowerCase();
    return (FULFILLMENT_MODES as readonly string[]).includes(mode) ? (mode as FulfillmentMode) : null;
}

/** Lowercased, de-duplicated category list, capped at 10 like the vendor app. */
export function normalizeCategories(raw: unknown, fallbackType?: string | null): string[] {
    const list = Array.isArray(raw) ? raw : [];
    const cleaned = [...new Set(list.map((c) => String(c ?? '').trim().toLowerCase()).filter(Boolean))];
    if (cleaned.length === 0 && fallbackType) return [String(fallbackType).trim().toLowerCase()];
    return cleaned.slice(0, 10);
}

/** IANA time zone check, so a typo can't break availability checks later. */
export function isValidTimezone(raw: unknown): boolean {
    const tz = String(raw ?? '').trim();
    if (!tz) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

export type GeocodeResult = { latitude: number; longitude: number } | null;

/**
 * Looks up coordinates from the written address so a merchant can be saved without a map pin.
 * Never throws: a missing key or a failed lookup returns null and the caller reports a warning.
 */
export async function geocodeAddress(parts: {
    address?: string | null;
    area?: string | null;
    city?: string | null;
    state?: string | null;
}): Promise<GeocodeResult> {
    const key = process.env.GOOGLE_MAPS_API_KEY || process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;
    if (!key) return null;
    const query = [parts.address, parts.area, parts.city, parts.state, NIGERIA_COUNTRY]
        .map(cleanText)
        .filter(Boolean)
        .join(', ');
    if (!parts.address && !parts.city) return null;
    try {
        const res = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
            params: { address: query, components: 'country:NG', key },
            timeout: 6000,
        });
        const first = res.data?.status === 'OK' ? res.data?.results?.[0] : null;
        const lat = Number(first?.geometry?.location?.lat);
        const lng = Number(first?.geometry?.location?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        return { latitude: lat, longitude: lng };
    } catch (err: any) {
        console.warn('[GEOCODE] lookup failed:', err?.message || err);
        return null;
    }
}
