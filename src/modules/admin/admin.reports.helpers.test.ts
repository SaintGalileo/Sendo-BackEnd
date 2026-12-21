import { describe, expect, it } from 'vitest';
import {
    normalizeLagosDateBounds,
    paginateArray,
    parseReportFilters,
    resolveEffectiveMerchantIds,
    resolveOrderStatuses,
} from './admin.reports.helpers';

describe('admin.reports.helpers', () => {
    it('normalizes YYYY-MM-DD bounds to Africa/Lagos UTC+1 range', () => {
        const bounds = normalizeLagosDateBounds('2026-11-13', '2026-11-13');
        expect(bounds.fromGte).toBe('2026-11-12T23:00:00.000Z');
        expect(bounds.toLt).toBe('2026-11-13T23:00:00.000Z');
    });

    it('preserves full ISO timestamps when provided', () => {
        const bounds = normalizeLagosDateBounds('2026-11-13T08:00:00.000Z', '2026-11-14T22:59:59.999Z');
        expect(bounds.fromGte).toBe('2026-11-13T08:00:00.000Z');
        expect(bounds.toLte).toBe('2026-11-14T22:59:59.999Z');
    });

    it('maps order status aliases and respects "all"', () => {
        expect(resolveOrderStatuses(undefined, ['delivered'])).toEqual(['delivered']);
        expect(resolveOrderStatuses('all', ['delivered'])).toBeNull();
        expect(resolveOrderStatuses('canceled')).toEqual(['cancelled']);
        expect(resolveOrderStatuses('processing')).toEqual(['preparing', 'ready_for_pickup']);
        expect(resolveOrderStatuses('en_route')).toEqual(['picked_up', 'on_the_way']);
    });

    it('intersects scope merchant IDs with an explicit merchant_id filter', () => {
        expect(resolveEffectiveMerchantIds(null, 'm1')).toEqual(['m1']);
        expect(resolveEffectiveMerchantIds(['m1', 'm2'], 'm1')).toEqual(['m1']);
        expect(resolveEffectiveMerchantIds(['m1', 'm2'], 'm3')).toEqual([]);
        expect(resolveEffectiveMerchantIds(['m1', 'm2'], 'all')).toEqual(['m1', 'm2']);
    });

    it('paginates arrays accurately and clamps out-of-range pages', () => {
        const rows = [1, 2, 3, 4, 5];
        const p1 = paginateArray(rows, 1, 2);
        expect(p1.items).toEqual([1, 2]);
        expect(p1.pagination).toEqual({ page: 1, limit: 2, total: 5, totalPages: 3 });

        const p9 = paginateArray(rows, 9, 2);
        expect(p9.items).toEqual([5]);
        expect(p9.pagination).toEqual({ page: 3, limit: 2, total: 5, totalPages: 3 });

        const empty = paginateArray([], 1, 20);
        expect(empty.items).toEqual([]);
        expect(empty.pagination).toEqual({ page: 1, limit: 20, total: 0, totalPages: 0 });
    });

    it('parses query parameters and strips sentinel "all" values', () => {
        const f = parseReportFilters({
            dateFrom: '2026-11-01',
            dateTo: '2026-11-30',
            zone_id: 'Calabar|Cross River',
            module_id: 'all',
            store_id: 'store-1',
            status: 'delivered',
            page: '2',
            limit: '50',
        });
        expect(f).toEqual({
            from: '2026-11-01',
            to: '2026-11-30',
            zone: 'Calabar|Cross River',
            city: undefined,
            state: undefined,
            module: undefined,
            merchant_id: 'store-1',
            courier_id: undefined,
            customer_id: undefined,
            category_id: undefined,
            status: 'delivered',
            payment_status: undefined,
            payment_method: undefined,
            fulfillment_type: undefined,
            type: undefined,
            search: undefined,
            page: 2,
            limit: 50,
        });
    });
});
