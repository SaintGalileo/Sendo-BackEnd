import { describe, expect, it } from 'vitest';
import { computeOrderCommission, summarizeOrderCommissions } from './admin.commission.helpers';

describe('admin.commission.helpers', () => {
    it('computes both vendor markup and courier delivery commission on a settled order', () => {
        const res = computeOrderCommission({
            subtotal: 11000,
            merchant_subtotal: 10000,
            delivery_fee: 1500,
            courier_earning: 1200,
            platform_commission: 300,
            total_price: 12500,
            courier_id: 'c-1',
        });

        expect(res).toEqual({
            subtotal: 11000,
            merchantSubtotal: 10000,
            deliveryFee: 1500,
            totalAmount: 12500,
            vendorPayout: 10000,
            courierPayout: 1200,
            vendorCommission: 1000,
            courierCommission: 300,
            totalCommission: 1300,
        });
    });

    it('falls back to courier share function when platform_commission and courier_earning are missing', () => {
        const res = computeOrderCommission(
            {
                subtotal: 5000,
                merchant_subtotal: 5000,
                delivery_fee: 2000,
                courier_earning: 0,
                platform_commission: null,
                total_price: 7000,
                courier_id: 'c-2',
            },
            (fee) => Math.round(fee * 0.8 * 100) / 100,
        );

        expect(res.vendorCommission).toBe(0);
        expect(res.courierPayout).toBe(1600);
        expect(res.courierCommission).toBe(400);
        expect(res.totalCommission).toBe(400);
    });

    it('returns zero vendor commission when merchant_subtotal is absent on legacy orders', () => {
        const res = computeOrderCommission({
            subtotal: 8000,
            merchant_subtotal: null,
            delivery_fee: 0,
            total_price: 8000,
            courier_id: null,
        });

        expect(res.vendorCommission).toBe(0);
        expect(res.courierCommission).toBe(0);
        expect(res.vendorPayout).toBe(8000);
        expect(res.totalCommission).toBe(0);
    });

    it('summarizes commission totals and average per order across multiple orders', () => {
        const summary = summarizeOrderCommissions([
            {
                subtotal: 10500,
                merchant_subtotal: 10000,
                delivery_fee: 1000,
                courier_earning: 800,
                platform_commission: 200,
                total_price: 11500,
                courier_id: 'c-1',
            },
            {
                subtotal: 6000,
                merchant_subtotal: 5500,
                delivery_fee: 1500,
                courier_earning: 1200,
                platform_commission: 300,
                total_price: 7500,
                courier_id: 'c-2',
            },
        ]);

        expect(summary).toEqual({
            ordersCount: 2,
            vendorCommission: 1000,
            courierCommission: 500,
            totalCommission: 1500,
            avgCommissionPerOrder: 750,
            grossSales: 19000,
            totalDeliveryFees: 2500,
            totalVendorPayouts: 15500,
            totalCourierPayouts: 2000,
        });
    });
});
