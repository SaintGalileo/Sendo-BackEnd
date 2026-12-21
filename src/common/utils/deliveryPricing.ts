export type PricingConfig = {
    /** Fallback rate for a vehicle with no per-km charge of its own. */
    perKmCharge: number;
    minFee: number;
    maxFee: number | null;
    /** Courier's share of the fee, 0 to 1. */
    courierShare: number;
    /**
     * Flat ₦ for the courier→store leg on a dashboard POS order.
     * A POS order has no live location for the courier who will be assigned, so this is not
     * taken from GPS and is not added to customer-app delivery quotes.
     * Fallback for a vehicle with no POS pickup fee of its own.
     */
    pickupLegFlatFee: number;
};

export type VehiclePricing = { name: string; perKmCharge: number; posPickupFee: number | null };

/** Fallback for any missing or bad value. */
export const DEFAULT_PRICING: PricingConfig = {
    perKmCharge: 200,
    minFee: 0,
    maxFee: null,
    courierShare: 0.9,
    pickupLegFlatFee: 1000,
};

function positive(value: unknown): number | null {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
}

function nonNegative(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Turns a `delivery_config` row into usable pricing. Any missing or nonsensical value
 * (zero per-km rate, commission outside 1-100) falls back to the default,
 * so a bad edit can never produce free or negative deliveries.
 */
export function sanitizePricingConfig(row: Record<string, unknown> | null | undefined): PricingConfig {
    if (!row) return { ...DEFAULT_PRICING };
    const perKmCharge = positive(row.per_km_charge) ?? DEFAULT_PRICING.perKmCharge;
    let minFee = nonNegative(row.min_delivery_fee) ?? 0;
    let maxFee = positive(row.max_delivery_fee);
    if (maxFee !== null && maxFee < minFee) {
        minFee = 0;
        maxFee = null;
    }
    const commission = Number(row.courier_commission_percent);
    const courierShare =
        Number.isFinite(commission) && commission > 0 && commission <= 100
            ? commission / 100
            : DEFAULT_PRICING.courierShare;
    const pickupLegFlatFee =
        nonNegative(row.pickup_leg_flat_fee) ?? DEFAULT_PRICING.pickupLegFlatFee;
    return { perKmCharge, minFee, maxFee, courierShare, pickupLegFlatFee };
}

export function roundToNearest50(amount: number): number {
    return Math.round(amount / 50) * 50;
}

/** Distance × the vehicle's per-km rate, rounded to the nearest 50, then held within the min/max limits. */
export function computeDeliveryFee(
    distanceKm: number,
    config: PricingConfig,
    vehicle?: VehiclePricing | null,
): number {
    const distance = Math.max(0, Number(distanceKm) || 0);
    const perKm = vehicle && vehicle.perKmCharge > 0 ? vehicle.perKmCharge : config.perKmCharge;

    let fee = roundToNearest50(distance * perKm);
    if (fee < config.minFee) fee = config.minFee;
    if (config.maxFee !== null && fee > config.maxFee) fee = config.maxFee;
    return fee;
}

/** Validates an admin edit of `delivery_config`. Returns the cleaned fields or the first problem found. */
export function validateDeliveryConfigUpdate(
    updates: Record<string, unknown>,
): { ok: true; values: Record<string, number | boolean | string> } | { ok: false; message: string } {
    const numeric: { key: string; label: string; min: number; max?: number; positiveOnly?: boolean }[] = [
        { key: 'per_km_charge', label: 'Per-km charge', min: 0, positiveOnly: true },
        { key: 'min_delivery_fee', label: 'Minimum fee', min: 0 },
        { key: 'max_delivery_fee', label: 'Maximum fee', min: 0 },
        { key: 'free_delivery_threshold', label: 'Free delivery threshold', min: 0 },
        { key: 'max_delivery_radius_km', label: 'Maximum delivery radius', min: 0, positiveOnly: true },
        { key: 'courier_commission_percent', label: 'Courier commission', min: 1, max: 100 },
        { key: 'surge_multiplier', label: 'Surge multiplier', min: 1, max: 10 },
        { key: 'surge_flat_fee', label: 'Surge flat fee', min: 0 },
        { key: 'pickup_leg_flat_fee', label: 'Pickup leg flat fee', min: 0 },
    ];
    const values: Record<string, number | boolean | string> = {};
    for (const rule of numeric) {
        if (updates[rule.key] === undefined) continue;
        const n = Number(updates[rule.key]);
        if (!Number.isFinite(n)) return { ok: false, message: `${rule.label} must be a number` };
        if (n < rule.min || (rule.positiveOnly && n <= 0)) {
            return {
                ok: false,
                message: rule.positiveOnly ? `${rule.label} must be greater than 0` : `${rule.label} must be at least ${rule.min}`,
            };
        }
        if (rule.max !== undefined && n > rule.max) return { ok: false, message: `${rule.label} must be at most ${rule.max}` };
        values[rule.key] = n;
    }
    for (const key of ['auto_assign_courier', 'surge_enabled']) {
        if (updates[key] !== undefined) values[key] = Boolean(updates[key]);
    }
    if (updates.surge_reason !== undefined) values.surge_reason = String(updates.surge_reason ?? '').trim().slice(0, 120);

    const min = values.min_delivery_fee as number | undefined;
    const max = values.max_delivery_fee as number | undefined;
    if (min !== undefined && max !== undefined && max > 0 && max < min) {
        return { ok: false, message: 'Maximum fee cannot be below the minimum fee' };
    }
    return { ok: true, values };
}
