/** DB `merchants.type` values for commercial merchants (25-category taxonomy). */
export const COMMERCIAL_MERCHANT_TYPES = [
    'supermarket_groceries',
    'food_restaurant',
    'bakery_confectionery',
    'pharmacy_healthcare',
    'beauty_personal_care',
    'fashion_clothing',
    'shoes_bags',
    'jewellery_accessories',
    'electronics_gadgets',
    'phones_computers',
    'home_living',
    'baby_kids',
    'sports_fitness',
    'books_stationery',
    'automotive',
    'hardware_building',
    'agriculture_farm_supplies',
    'pet_supplies',
    'gifts_speciality',
    'alcohol_beverages',
    'office_business_supplies',
    'local_specialty_products',
    'services',
    'wholesale_bulk',
    'other',
] as const;

export type MerchantType = (typeof COMMERCIAL_MERCHANT_TYPES)[number];

const COMMERCIAL_SET = new Set(COMMERCIAL_MERCHANT_TYPES as readonly string[]);

/**
 * Legacy + canonical `merchants.type` values for a module id.
 * Consumer discovery already expands aliases; admin scope must too or
 * filtered product/store lists come back empty for older rows.
 */
const MODULE_TYPE_ALIASES: Record<string, string[]> = {
    food_restaurant: ['food_restaurant', 'restaurant', 'food'],
    supermarket_groceries: ['supermarket_groceries', 'grocery', 'groceries', 'supermarket'],
    bakery_confectionery: ['bakery_confectionery', 'bakery'],
    pharmacy_healthcare: ['pharmacy_healthcare', 'pharmacy'],
    alcohol_beverages: ['alcohol_beverages', 'wine', 'drinks', 'alcohol'],
    fashion_clothing: ['fashion_clothing', 'fashion', 'clothing'],
    electronics_gadgets: ['electronics_gadgets', 'electronics'],
    phones_computers: ['phones_computers', 'phones', 'computers'],
    home_living: ['home_living', 'home'],
    other: ['other', 'store'],
};

/**
 * Map admin module → merchants.type values used for list/dashboard filters.
 * Missing / "all" → null (no type filter; same as reports).
 * parcel/rental → null (special paths).
 */
export function moduleToMerchantTypes(
    moduleId: string | null | undefined,
): string[] | null {
    if (moduleId == null || String(moduleId).trim() === '') return null;
    const id = String(moduleId).toLowerCase();
    // "All modules" must not restrict by type — otherwise legacy rows fall out.
    if (id === 'all') return null;

    // Special paths: parcel/rental do not restrict merchant.type.
    if (id === 'parcel' || id === 'rental') return null;

    if (MODULE_TYPE_ALIASES[id]) return MODULE_TYPE_ALIASES[id];
    if (COMMERCIAL_SET.has(id)) return [id];
    return null;
}

/** True when module should apply commercial merchant-type filtering. */
export function isCommercialModule(moduleId: string | null | undefined): boolean {
    const id = String(moduleId || '').toLowerCase();
    return id === 'all' || COMMERCIAL_SET.has(id);
}

/** Parse zone key "City|State" into city/state filters. */
export function parseZoneKey(zone: string | null | undefined): {
    city?: string;
    state?: string;
} {
    const raw = String(zone || '').trim();
    if (!raw || raw === 'all') return {};
    const pipe = raw.indexOf('|');
    if (pipe === -1) {
        return { city: raw };
    }
    const city = raw.slice(0, pipe).trim();
    const state = raw.slice(pipe + 1).trim();
    const out: { city?: string; state?: string } = {};
    if (city) out.city = city;
    if (state) out.state = state;
    return out;
}

export function zoneKeyFromCityState(city: string, state?: string | null): string {
    const c = String(city || '').trim();
    const s = String(state || '').trim();
    return s ? `${c}|${s}` : c;
}
