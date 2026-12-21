import { describe, expect, it } from 'vitest';
import {
    DEFAULT_PRICING,
    computeDeliveryFee,
    roundToNearest50,
    sanitizePricingConfig,
    validateDeliveryConfigUpdate,
} from './deliveryPricing';

describe('computeDeliveryFee with default pricing', () => {
    it('is distance × per-km, rounded to the nearest 50', () => {
        expect(computeDeliveryFee(2.5, DEFAULT_PRICING)).toBe(500);
        expect(computeDeliveryFee(7, DEFAULT_PRICING)).toBe(1400);
        expect(computeDeliveryFee(7.6, DEFAULT_PRICING)).toBe(1500);
        expect(computeDeliveryFee(0, DEFAULT_PRICING)).toBe(0);
    });
});

describe('roundToNearest50', () => {
    it('rounds to the nearest 50', () => {
        expect(roundToNearest50(1887.5)).toBe(1900);
        expect(roundToNearest50(2072.5)).toBe(2050);
        expect(roundToNearest50(1510)).toBe(1500);
    });
});

describe('sanitizePricingConfig', () => {
    it('uses a valid live row', () => {
        const cfg = sanitizePricingConfig({
            per_km_charge: 250,
            min_delivery_fee: 500,
            max_delivery_fee: 10000,
            courier_commission_percent: 75,
        });
        expect(cfg).toEqual({
            perKmCharge: 250,
            minFee: 500,
            maxFee: 10000,
            courierShare: 0.75,
            pickupLegFlatFee: 1000,
        });
    });
    it('falls back for zero, negative or missing values', () => {
        const cfg = sanitizePricingConfig({ per_km_charge: 0, courier_commission_percent: 0 });
        expect(cfg.perKmCharge).toBe(200);
        expect(cfg.courierShare).toBe(0.9);
        expect(sanitizePricingConfig({ per_km_charge: -5 }).perKmCharge).toBe(200);
        expect(sanitizePricingConfig(null)).toEqual(DEFAULT_PRICING);
    });
    it('drops a maximum that is below the minimum', () => {
        const cfg = sanitizePricingConfig({ min_delivery_fee: 900, max_delivery_fee: 400 });
        expect(cfg.minFee).toBe(0);
        expect(cfg.maxFee).toBeNull();
    });
});

describe('fee limits and vehicle pricing', () => {
    const cfg = sanitizePricingConfig({ per_km_charge: 200, min_delivery_fee: 500, max_delivery_fee: 10000 });
    it('clamps to min and max', () => {
        expect(computeDeliveryFee(1, cfg)).toBe(500);
        expect(computeDeliveryFee(80, cfg)).toBe(10000);
    });
    it("uses the vehicle's per-km rate when it has one", () => {
        expect(computeDeliveryFee(7.55, cfg, { name: 'bike', perKmCharge: 250, posPickupFee: 1000 })).toBe(1900);
        expect(computeDeliveryFee(7.55, cfg, { name: 'bike', perKmCharge: 0, posPickupFee: null })).toBe(1500);
    });
});

describe('validateDeliveryConfigUpdate', () => {
    it('accepts sensible values', () => {
        const res = validateDeliveryConfigUpdate({ per_km_charge: '250', courier_commission_percent: 80, surge_enabled: 1 });
        expect(res).toEqual({ ok: true, values: { per_km_charge: 250, courier_commission_percent: 80, surge_enabled: true } });
    });
    it('rejects free deliveries, bad commission and inverted limits', () => {
        expect(validateDeliveryConfigUpdate({ per_km_charge: 0 }).ok).toBe(false);
        expect(validateDeliveryConfigUpdate({ courier_commission_percent: 120 }).ok).toBe(false);
        expect(validateDeliveryConfigUpdate({ per_km_charge: 'abc' }).ok).toBe(false);
        expect(validateDeliveryConfigUpdate({ min_delivery_fee: 900, max_delivery_fee: 400 }).ok).toBe(false);
    });
    it('ignores unknown and retired fields', () => {
        const res = validateDeliveryConfigUpdate({ id: 'other', hacked: true, base_fee: 1500, min_delivery_fee: 0 });
        expect(res).toEqual({ ok: true, values: { min_delivery_fee: 0 } });
    });
});
