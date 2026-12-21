import { describe, expect, it } from 'vitest';
import {
    buildRentalDashboardSummary,
    buildRentalProviderWiseReport,
    buildRentalProviderWiseTaxesReport,
    buildRentalTransactionReport,
    buildRentalTripReport,
    buildRentalVehicleReport,
    parseRentalReportQuery,
    type RentalDataset,
} from './admin.rental.reports';
import { lagosDateRangeBounds, lagosPeriodStartIso } from '../../common/utils/lagosTime';

function emptyDataset(): RentalDataset {
    return {
        trips: [],
        rentalOrders: [],
        providers: [],
        vehicles: [],
        users: new Map(),
        taxesConfigured: false,
    };
}

function sampleDataset(): RentalDataset {
    return {
        providers: [
            {
                id: 'prov-1',
                name: 'Ada Obi',
                company: 'SwiftDrive',
                city: 'Lagos',
                state: 'Lagos',
                status: 'active',
                source: 'rental_providers',
            },
            {
                id: 'prov-2',
                name: 'Bola Ade',
                company: 'Calabar Fleet',
                city: 'Calabar',
                state: 'Cross River',
                status: 'active',
                source: 'rental_providers',
            },
        ],
        vehicles: [
            {
                id: 'veh-1',
                providerId: 'prov-1',
                name: 'Toyota Camry 2023',
                category: 'Sedan',
                registrationNo: 'LSD-101AA',
                city: 'Lagos',
                state: 'Lagos',
                status: 'active',
                source: 'rental_vehicles',
            },
            {
                id: 'veh-2',
                providerId: 'prov-1',
                name: 'Lexus RX 350',
                category: 'SUV',
                registrationNo: 'LSD-202BB',
                city: 'Lagos',
                state: 'Lagos',
                status: 'inactive',
                source: 'rental_vehicles',
            },
            {
                id: 'veh-3',
                providerId: 'prov-2',
                name: 'Toyota Hiace',
                category: 'Van',
                registrationNo: 'CRS-303CC',
                city: 'Calabar',
                state: 'Cross River',
                status: 'active',
                source: 'rental_vehicles',
            },
        ],
        users: new Map([
            ['cust-1', { id: 'cust-1', name: 'Chidi Eze', phone: '+2348011111111' }],
            ['cust-2', { id: 'cust-2', name: 'Ngozi Uche', phone: '+2348022222222' }],
        ]),
        trips: [
            {
                id: 't-1',
                trip_number: 'TRP-001',
                provider_id: 'prov-1',
                vehicle_id: 'veh-1',
                customer_id: 'cust-1',
                status: 'completed',
                payment_status: 'paid',
                payment_method: 'card',
                trip_type: 'Per Day',
                amount: 50000,
                platform_commission: 5000,
                provider_earning: 41250,
                tax_amount: 3750,
                created_at: '2026-12-03T10:00:00Z',
                starts_at: '2026-12-03T11:00:00Z',
                ends_at: '2026-12-04T11:00:00Z',
            },
            {
                id: 't-2',
                trip_number: 'TRP-002',
                provider_id: 'prov-1',
                vehicle_id: 'veh-2',
                customer_id: 'cust-2',
                status: 'cancelled',
                payment_status: 'refunded',
                payment_method: 'wallet',
                trip_type: 'Hourly',
                amount: 20000,
                platform_commission: 2000,
                tax_amount: 1500,
                created_at: '2026-12-04T23:30:00Z', // 2026-12-05 00:30 WAT
            },
            {
                id: 't-3',
                trip_number: 'TRP-003',
                provider_id: 'prov-2',
                vehicle_id: 'veh-3',
                customer_id: 'cust-1',
                status: 'ongoing',
                payment_status: 'pending',
                payment_method: 'bank_transfer',
                trip_type: 'Distance',
                amount: 30000,
                created_at: '2026-12-04T12:00:00Z',
            },
        ],
        rentalOrders: [],
        taxesConfigured: true,
    };
}

describe('lagos date bounds and query parsing', () => {
    it('aligns date-only from/to bounds to Africa/Lagos (+01:00)', () => {
        const bounds = lagosDateRangeBounds('2026-12-05', '2026-12-05');
        expect(bounds.fromIso).toBe('2026-12-04T23:00:00.000Z');
        expect(bounds.toIso).toBe('2026-12-05T22:59:59.999Z');
    });

    it('supports last_30_days period start in Lagos time', () => {
        const now = new Date('2026-12-04T10:00:00Z');
        expect(lagosPeriodStartIso('last_30_days', now)).toBe('2026-11-04T23:00:00.000Z');
    });

    it('parses filter aliases cleanly', () => {
        const parsed = parseRentalReportQuery({
            dateFrom: '2026-12-01',
            dateTo: '2026-12-05',
            zone_id: 'Lagos|Lagos',
            providerId: 'prov-1',
            q: 'TRP-001',
            page: '2',
            limit: '10',
            export: '1',
        });
        expect(parsed).toMatchObject({
            from: '2026-12-01',
            to: '2026-12-05',
            zone: 'Lagos|Lagos',
            providerId: 'prov-1',
            search: 'TRP-001',
            page: 2,
            limit: 10,
            exportAll: true,
        });
    });
});

describe('rental reports on empty database', () => {
    it('returns empty rows, zero KPIs, and no fabricated dropdown items', () => {
        const empty = emptyDataset();
        const txn = buildRentalTransactionReport(empty, {});
        expect(txn.data).toEqual([]);
        expect(txn.kpis.totalTransactions).toBe(0);
        expect(txn.kpis.completedTransaction).toBe(0);
        expect(txn.filterOptions.providers).toEqual([]);
        expect(txn.filterOptions.vehicles).toEqual([]);
        expect(txn.filterOptions.categories).toEqual([]);
        expect(txn.filterOptions.paymentMethods).toEqual([]);
        expect(txn.meta.hasData).toBe(false);

        const veh = buildRentalVehicleReport(empty, {});
        expect(veh.data).toEqual([]);
        expect(veh.kpis.totalVehicles).toBe(0);

        const prov = buildRentalProviderWiseReport(empty, {});
        expect(prov.data).toEqual([]);
        expect(prov.kpis.totalProviders).toBe(0);

        const trips = buildRentalTripReport(empty, {});
        expect(trips.data).toEqual([]);
        expect(trips.kpis.totalTrips).toBe(0);

        const taxes = buildRentalProviderWiseTaxesReport(empty, {});
        expect(taxes.data).toEqual([]);
        expect(taxes.kpis.totalTaxAmount).toBe(0);
    });
});

describe('rental reports filtering, KPIs, pagination, and Lagos boundaries', () => {
    it('excludes cancelled trip commission from transaction KPIs and paginates server-side', () => {
        const ds = sampleDataset();
        const res = buildRentalTransactionReport(ds, { page: 1, limit: 1, sortBy: 'trip_id', sortDir: 'asc' });

        expect(res.pagination).toEqual({ page: 1, limit: 1, total: 3, totalPages: 3 });
        expect(res.data).toHaveLength(1);
        expect(res.data[0].trip_id).toBe('TRP-001');
        // KPIs cover ALL 3 filtered rows even though page limit is 1
        expect(res.kpis.totalTransactions).toBe(3);
        expect(res.kpis.completedCount).toBe(1);
        expect(res.kpis.completedTransaction).toBe(50000);
        expect(res.kpis.totalGrossAmount).toBe(100000);
        // Cancelled trip t-2 must contribute 0 admin/provider earning
        expect(res.kpis.adminEarning).toBe(5000);
        expect(res.kpis.providerEarning).toBe(41250);
    });

    it('filters by Africa/Lagos date boundary (23:30 UTC is next day in Lagos)', () => {
        const ds = sampleDataset();
        const res = buildRentalTripReport(ds, { from: '2026-12-05', to: '2026-12-05' });
        expect(res.data.map((r) => r.trip_id)).toEqual(['TRP-002']);
    });

    it('filters by zone, provider, category, status, and paymentMethod', () => {
        const ds = sampleDataset();

        const byZone = buildRentalTripReport(ds, { zone: 'Calabar|Cross River' });
        expect(byZone.data.map((r) => r.trip_id)).toEqual(['TRP-003']);
        expect(byZone.data[0].customer).toBe('Chidi Eze');

        const byMethod = buildRentalTransactionReport(ds, { paymentMethod: 'card' });
        expect(byMethod.data.map((r) => r.trip_id)).toEqual(['TRP-001']);

        const byCategory = buildRentalVehicleReport(ds, { category: 'SUV' });
        expect(byCategory.data.map((r) => r.vehicle)).toEqual(['Lexus RX 350']);
        expect(byCategory.kpis.activeVehicles).toBe(0);
    });

    it('aggregates provider-wise and tax reports accurately without cancelled trips in tax totals', () => {
        const ds = sampleDataset();

        const prov = buildRentalProviderWiseReport(ds, {});
        expect(prov.data).toHaveLength(2);
        const swift = prov.data.find((r) => r.provider_id === 'prov-1')!;
        expect(swift.vehicles).toBe(2);
        expect(swift.trips).toBe(2);
        expect(swift.completed_trips).toBe(1);
        expect(swift.cancelled_trips).toBe(1);
        expect(swift.admin_earning).toBe(5000);

        const taxes = buildRentalProviderWiseTaxesReport(ds, {});
        const swiftTax = taxes.data.find((r) => r.provider_id === 'prov-1')!;
        // t-2 is cancelled so excluded by default from tax totals
        expect(swiftTax.trips).toBe(1);
        expect(swiftTax.total_amount).toBe(50000);
        expect(swiftTax.tax_amount).toBe(3750);
        expect(swiftTax.effective_tax_rate).toBe(7.5);
    });

    it('builds zone-aware rental dashboard summary with hydrated customer & provider names', () => {
        const ds = sampleDataset();
        const dash = buildRentalDashboardSummary(ds, {
            zone: 'Lagos|Lagos',
            range: 'year',
            now: new Date('2026-12-05T10:00:00Z'),
        });

        expect(dash.data.total_trips).toBe(2);
        expect(dash.data.trip_status).toEqual({ pending: 0, ongoing: 0, completed: 1, cancelled: 1 });
        expect(dash.data.total_providers).toBe(1);
        expect(dash.data.total_vehicles).toBe(2);
        expect(dash.data.gross_earnings).toBe(50000);
        expect(dash.data.admin_commission).toBe(5000);
        expect(dash.data.provider_earnings).toBe(41250);
        expect(dash.data.top_customers[0].name).toBe('Chidi Eze');
        expect(dash.data.top_providers[0].name).toBe('Ada Obi (SwiftDrive)');
        expect(dash.data.salesSeries).toEqual([{ date: '2026-12-03', label: '12-03', gross: 50000 }]);
    });
});
