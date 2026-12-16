import { describe, expect, it } from 'vitest';
import {
    DEFAULT_PRICING,
    computeDeliveryFee,
    sanitizePricingConfig,
    validateDeliveryConfigUpdate,
} from './deliveryPricing';

describe('computeDeliveryFee with default pricing', () => {
    it('matches the original fee table', () => {
        expect(computeDeliveryFee(2.5, DEFAULT_PRICING)).toBe(1000);
        expect(computeDeliveryFee(3, DEFAULT_PRICING)).toBe(1000);
        expect(computeDeliveryFee(7, DEFAULT_PRICING)).toBe(1800);
        expect(computeDeliveryFee(0, DEFAULT_PRICING)).toBe(1000);
    });
});

describe('sanitizePricingConfig', () => {
    it('uses a valid live row', () => {
        const cfg = sanitizePricingConfig({
            base_fee: 1500,
            base_distance_km: 2,
            per_km_charge: 250,
            min_delivery_fee: 500,
            max_delivery_fee: 10000,
            courier_commission_percent: 75,
        });
        expect(cfg).toEqual({
            baseFee: 1500,
            baseDistanceKm: 2,
            perKmCharge: 250,
            minFee: 500,
            maxFee: 10000,
            courierShare: 0.75,
            // Dashboard POS only: the assigned courier has no live location, so the
            // pickup leg is this flat amount. Customer-app quotes do not add it.
            pickupLegFlatFee: 1000,
        });
    });
    it('falls back for zero, negative or missing values', () => {
        const cfg = sanitizePricingConfig({ base_fee: 0, per_km_charge: -5, courier_commission_percent: 0 });
        expect(cfg.baseFee).toBe(1000);
        expect(cfg.perKmCharge).toBe(200);
        expect(cfg.courierShare).toBe(0.9);
        expect(sanitizePricingConfig(null)).toEqual(DEFAULT_PRICING);
    });
    it('drops a maximum that is below the minimum', () => {
        const cfg = sanitizePricingConfig({ min_delivery_fee: 900, max_delivery_fee: 400 });
        expect(cfg.minFee).toBe(0);
        expect(cfg.maxFee).toBeNull();
    });
});

describe('fee limits and vehicle pricing', () => {
    const cfg = sanitizePricingConfig({ base_fee: 1000, per_km_charge: 200, min_delivery_fee: 1200, max_delivery_fee: 2000 });
    it('clamps to min and max', () => {
        expect(computeDeliveryFee(1, cfg)).toBe(1200);
        expect(computeDeliveryFee(40, cfg)).toBe(2000);
    });
    it('uses a vehicle category when it has a base fee', () => {
        expect(computeDeliveryFee(5, DEFAULT_PRICING, { name: 'bike', baseFee: 800, perKmCharge: 100 })).toBe(1000);
        expect(computeDeliveryFee(5, DEFAULT_PRICING, { name: 'bike', baseFee: 0, perKmCharge: 100 })).toBe(1400);
    });
});

describe('validateDeliveryConfigUpdate', () => {
    it('accepts sensible values', () => {
        const res = validateDeliveryConfigUpdate({ base_fee: '1200', courier_commission_percent: 80, surge_enabled: 1 });
        expect(res).toEqual({ ok: true, values: { base_fee: 1200, courier_commission_percent: 80, surge_enabled: true } });
    });
    it('rejects free deliveries, bad commission and inverted limits', () => {
        expect(validateDeliveryConfigUpdate({ base_fee: 0 }).ok).toBe(false);
        expect(validateDeliveryConfigUpdate({ courier_commission_percent: 120 }).ok).toBe(false);
        expect(validateDeliveryConfigUpdate({ per_km_charge: 'abc' }).ok).toBe(false);
        expect(validateDeliveryConfigUpdate({ min_delivery_fee: 900, max_delivery_fee: 400 }).ok).toBe(false);
    });
    it('ignores unknown fields', () => {
        const res = validateDeliveryConfigUpdate({ id: 'other', hacked: true, per_km_charge: 0 });
        expect(res).toEqual({ ok: true, values: { per_km_charge: 0 } });
    });
});
