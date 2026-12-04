import { supabase } from '../../config/supabase';
import {
    lagosDateKey,
    lagosDateRangeBounds,
    lagosPeriodStartIso,
} from '../../common/utils/lagosTime';
import { parseZoneKey } from './moduleMerchantTypes';

export interface RentalReportQuery {
    from?: string;
    to?: string;
    zone?: string;
    city?: string;
    state?: string;
    providerId?: string;
    vehicleId?: string;
    category?: string;
    status?: string;
    paymentMethod?: string;
    paymentStatus?: string;
    search?: string;
    page?: number;
    limit?: number;
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    exportAll?: boolean;
}

export interface RentalProviderRecord {
    id: string;
    name: string;
    company?: string | null;
    email?: string | null;
    phone?: string | null;
    city?: string | null;
    state?: string | null;
    status?: string | null;
    source: 'rental_providers' | 'merchants' | 'trip_ref';
}

export interface RentalVehicleRecord {
    id: string;
    providerId?: string | null;
    name: string;
    category?: string | null;
    registrationNo?: string | null;
    city?: string | null;
    state?: string | null;
    status?: string | null;
    source: 'rental_vehicles' | 'trip_ref';
}

export interface RentalUserRecord {
    id: string;
    name: string;
    email?: string | null;
    phone?: string | null;
}

export interface RentalDataset {
    trips: Record<string, unknown>[];
    rentalOrders: Record<string, unknown>[];
    providers: RentalProviderRecord[];
    vehicles: RentalVehicleRecord[];
    users: Map<string, RentalUserRecord>;
    taxesConfigured: boolean;
}

export interface RentalFilterOptions {
    providers: Array<{
        id: string;
        name: string;
        company: string | null;
        city: string | null;
        state: string | null;
    }>;
    vehicles: Array<{
        id: string;
        name: string;
        category: string | null;
        registrationNo: string | null;
        providerId: string | null;
    }>;
    categories: string[];
    statuses: string[];
    paymentMethods: string[];
}

export interface RentalPagination {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
}

export interface NormalizedRentalTrip {
    id: string;
    tripNumber: string;
    providerId: string;
    provider: string;
    providerCompany: string | null;
    providerSource: 'rental_providers' | 'merchants' | 'trip_ref' | 'unknown';
    vehicleId: string;
    vehicleName: string;
    vehicleCategory: string;
    vehicleRegNo: string;
    customerId: string;
    customerName: string;
    customerPhone: string | null;
    city: string | null;
    state: string | null;
    zoneLabel: string;
    status: string;
    rawStatus: string;
    paymentStatus: string;
    paymentMethod: string;
    tripType: string;
    amount: number;
    taxAmount: number;
    adminEarning: number;
    providerEarning: number;
    startsAt: string | null;
    endsAt: string | null;
    createdAt: string | null;
    source: 'trips' | 'orders';
}

const num = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};

const round2 = (v: number): number => Math.round(v * 100) / 100;

function trimOrNull(v: unknown): string | null {
    const s = String(v ?? '').trim();
    return s ? s : null;
}

export function normalizeTripStatus(raw: unknown): string {
    const s = String(raw ?? '').trim().toLowerCase();
    if (!s) return 'pending';
    if (s === 'pending') return 'pending';
    if (['ongoing', 'accepted', 'in_progress', 'active', 'picked_up', 'on_the_way', 'preparing', 'ready_for_pickup'].includes(s)) {
        return 'ongoing';
    }
    if (['completed', 'delivered', 'finished'].includes(s)) return 'completed';
    if (['cancelled', 'canceled'].includes(s)) return 'cancelled';
    return s;
}

export function parseRentalReportQuery(raw: Record<string, unknown>): RentalReportQuery {
    const str = (key: string, alt?: string): string | undefined => {
        const val = raw[key] ?? (alt ? raw[alt] : undefined);
        if (val === undefined || val === null) return undefined;
        const s = String(val).trim();
        return s || undefined;
    };

    const pageRaw = Number(raw.page);
    const limitRaw = Number(raw.limit);
    const exportFlag = String(raw.export ?? raw.exportAll ?? '').trim().toLowerCase();
    const sortDirRaw = String(raw.sort_dir ?? raw.sortDir ?? '').trim().toLowerCase();

    return {
        from: str('from', 'dateFrom'),
        to: str('to', 'dateTo'),
        zone: str('zone', 'zone_id'),
        city: str('city'),
        state: str('state'),
        providerId: str('provider_id', 'providerId'),
        vehicleId: str('vehicle_id', 'vehicleId'),
        category: str('category'),
        status: str('status'),
        paymentMethod: str('payment_method', 'paymentMethod'),
        paymentStatus: str('payment_status', 'paymentStatus'),
        search: str('search', 'q'),
        page: Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1,
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 20,
        sortBy: str('sort_by', 'sortBy'),
        sortDir: sortDirRaw === 'asc' || sortDirRaw === 'desc' ? sortDirRaw : undefined,
        exportAll: exportFlag === '1' || exportFlag === 'true' || exportFlag === 'all',
    };
}

function zoneBounds(query: RentalReportQuery): { city?: string; state?: string } {
    const parsed = parseZoneKey(query.zone);
    const city = query.city?.trim() || parsed.city;
    const state = query.state?.trim() || parsed.state;
    const out: { city?: string; state?: string } = {};
    if (city) out.city = city.toLowerCase();
    if (state) out.state = state.toLowerCase();
    return out;
}

function matchesLocation(
    recordCity: string | null | undefined,
    recordState: string | null | undefined,
    bounds: { city?: string; state?: string },
): boolean {
    if (!bounds.city && !bounds.state) return true;
    const rc = (recordCity || '').trim().toLowerCase();
    const rs = (recordState || '').trim().toLowerCase();
    if (bounds.city && rc !== bounds.city) return false;
    if (bounds.state && rs !== bounds.state) return false;
    return true;
}

function formatProviderLabel(p: { name: string; company?: string | null }): string {
    return p.company ? `${p.name} (${p.company})` : p.name;
}

function formatLocationLabel(city: string | null | undefined, state: string | null | undefined): string {
    const c = (city || '').trim();
    const s = (state || '').trim();
    if (c && s) return `${c}, ${s}`;
    if (c) return c;
    if (s) return s;
    return '—';
}

function compareValues(a: unknown, b: unknown, dir: 'asc' | 'desc'): number {
    let cmp = 0;
    if (typeof a === 'number' && typeof b === 'number') {
        cmp = a - b;
    } else {
        cmp = String(a ?? '').localeCompare(String(b ?? ''), undefined, {
            numeric: true,
            sensitivity: 'base',
        });
    }
    return dir === 'asc' ? cmp : -cmp;
}

function paginateRows<T>(rows: T[], query: RentalReportQuery): { rows: T[]; pagination: RentalPagination } {
    const page = Math.max(1, query.page || 1);
    const limit = query.exportAll ? Math.max(1, Math.min(5000, rows.length || 5000)) : Math.min(200, Math.max(1, query.limit || 20));
    const total = rows.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const safePage = totalPages === 0 ? 1 : Math.min(page, totalPages);
    const offset = (safePage - 1) * limit;
    return {
        rows: rows.slice(offset, offset + limit),
        pagination: { page: safePage, limit, total, totalPages },
    };
}

function buildUserDisplayName(u: Record<string, unknown>): string {
    const full = [u.first_name, u.last_name]
        .map((v) => String(v ?? '').trim())
        .filter(Boolean)
        .join(' ');
    if (full) return full;
    return String(u.email || u.phone || u.id || 'Customer');
}

export async function loadRentalDataset(): Promise<RentalDataset> {
    const [tripsRes, settingsRes, merchantsRes] = await Promise.all([
        supabase
            .from('trips')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(5000),
        supabase
            .from('admin_settings')
            .select('key, value')
            .in('key', ['rental_providers', 'rental_vehicles', 'taxes']),
        supabase
            .from('merchants')
            .select('id, name, type, city, state, email, phone')
            .limit(2000),
    ]);

    if (tripsRes.error) {
        const msg = tripsRes.error.message || '';
        // Only hard-fail if it's an auth/connection issue rather than an optional table error
        if (!/relation .* does not exist|could not find the table/i.test(msg)) {
            throw new Error(msg);
        }
    }

    const trips = (!tripsRes.error && Array.isArray(tripsRes.data))
        ? (tripsRes.data as Record<string, unknown>[])
        : [];

    // Probe orders.module = 'rental' silently (module column is added by rental_reporting_columns.sql)
    let rentalOrders: Record<string, unknown>[] = [];
    const ordersProbe = await supabase
        .from('orders')
        .select('id, order_number, status, payment_status, payment_method, total_price, platform_commission, tax_amount, created_at, merchant_id, consumer_id, module, trip_type')
        .eq('module', 'rental')
        .order('created_at', { ascending: false })
        .limit(2000);
    if (!ordersProbe.error && Array.isArray(ordersProbe.data)) {
        rentalOrders = ordersProbe.data as Record<string, unknown>[];
    }

    const settingsMap = new Map<string, unknown>();
    for (const row of (settingsRes.data || []) as Array<{ key: string; value: unknown }>) {
        settingsMap.set(row.key, row.value);
    }

    const rawProviders = Array.isArray(settingsMap.get('rental_providers'))
        ? (settingsMap.get('rental_providers') as Record<string, unknown>[])
        : [];
    const rawVehicles = Array.isArray(settingsMap.get('rental_vehicles'))
        ? (settingsMap.get('rental_vehicles') as Record<string, unknown>[])
        : [];
    const rawTaxes = settingsMap.get('taxes');
    const taxesConfigured = Array.isArray(rawTaxes) && rawTaxes.length > 0;

    const providerMap = new Map<string, RentalProviderRecord>();
    for (const p of rawProviders) {
        const id = trimOrNull(p.id);
        if (!id) continue;
        providerMap.set(id, {
            id,
            name: String(p.name || p.company || id).trim(),
            company: trimOrNull(p.company),
            email: trimOrNull(p.email),
            phone: trimOrNull(p.phone),
            city: trimOrNull(p.city),
            state: trimOrNull(p.state),
            status: trimOrNull(p.status) || 'active',
            source: 'rental_providers',
        });
    }

    const referencedProviderIds = new Set<string>();
    for (const t of trips) {
        const pid = trimOrNull(t.provider_id);
        if (pid) referencedProviderIds.add(pid);
    }
    for (const o of rentalOrders) {
        const mid = trimOrNull(o.merchant_id);
        if (mid) referencedProviderIds.add(mid);
    }
    for (const v of rawVehicles) {
        const pid = trimOrNull(v.provider_id);
        if (pid) referencedProviderIds.add(pid);
    }

    for (const m of (merchantsRes.data || []) as Record<string, unknown>[]) {
        const id = trimOrNull(m.id);
        if (!id) continue;
        const type = String(m.type || '').toLowerCase();
        if (type !== 'rental' && !referencedProviderIds.has(id)) continue;
        if (!providerMap.has(id)) {
            providerMap.set(id, {
                id,
                name: String(m.name || id).trim(),
                company: null,
                email: trimOrNull(m.email),
                phone: trimOrNull(m.phone),
                city: trimOrNull(m.city),
                state: trimOrNull(m.state),
                status: 'active',
                source: 'merchants',
            });
        } else {
            const existing = providerMap.get(id)!;
            if (!existing.city && trimOrNull(m.city)) existing.city = trimOrNull(m.city);
            if (!existing.state && trimOrNull(m.state)) existing.state = trimOrNull(m.state);
        }
    }

    const vehicleMap = new Map<string, RentalVehicleRecord>();
    for (const v of rawVehicles) {
        const id = trimOrNull(v.id);
        if (!id) continue;
        const providerId = trimOrNull(v.provider_id);
        const linkedProvider = providerId ? providerMap.get(providerId) : undefined;
        vehicleMap.set(id, {
            id,
            providerId,
            name: String(v.name || v.vehicle_name || v.model || v.registration_no || id).trim(),
            category: trimOrNull(v.category),
            registrationNo: trimOrNull(v.registration_no),
            city: trimOrNull(v.city) || linkedProvider?.city || null,
            state: trimOrNull(v.state) || linkedProvider?.state || null,
            status: trimOrNull(v.status) || 'active',
            source: 'rental_vehicles',
        });
    }

    // Hydrate customers referenced in trips or rental orders
    const customerIds = Array.from(
        new Set([
            ...trips.map((t) => trimOrNull(t.customer_id)).filter((x): x is string => Boolean(x)),
            ...rentalOrders.map((o) => trimOrNull(o.consumer_id)).filter((x): x is string => Boolean(x)),
        ]),
    );
    const users = new Map<string, RentalUserRecord>();
    if (customerIds.length > 0) {
        for (let i = 0; i < customerIds.length; i += 200) {
            const slice = customerIds.slice(i, i + 200);
            const { data: userRows } = await supabase
                .from('users')
                .select('id, first_name, last_name, email, phone')
                .in('id', slice);
            for (const u of (userRows || []) as Record<string, unknown>[]) {
                const uid = trimOrNull(u.id);
                if (!uid) continue;
                users.set(uid, {
                    id: uid,
                    name: buildUserDisplayName(u),
                    email: trimOrNull(u.email),
                    phone: trimOrNull(u.phone),
                });
            }
        }
    }

    return {
        trips,
        rentalOrders,
        providers: Array.from(providerMap.values()),
        vehicles: Array.from(vehicleMap.values()),
        users,
        taxesConfigured,
    };
}

function normalizeDatasetTrips(dataset: RentalDataset): {
    trips: NormalizedRentalTrip[];
    providerMap: Map<string, RentalProviderRecord>;
    vehicleMap: Map<string, RentalVehicleRecord>;
} {
    const providerMap = new Map<string, RentalProviderRecord>();
    for (const p of dataset.providers) providerMap.set(p.id, p);

    const vehicleMap = new Map<string, RentalVehicleRecord>();
    for (const v of dataset.vehicles) vehicleMap.set(v.id, v);

    const out: NormalizedRentalTrip[] = [];

    const ingest = (raw: Record<string, unknown>, source: 'trips' | 'orders') => {
        const id = String(raw.id ?? '');
        if (!id) return;

        const providerId = String(raw.provider_id ?? raw.merchant_id ?? '').trim();
        const providerRec = providerId ? providerMap.get(providerId) : undefined;
        const providerName =
            (providerRec ? formatProviderLabel(providerRec) : null) ||
            trimOrNull(raw.provider_name) ||
            trimOrNull(raw.provider) ||
            (providerId ? `Provider ${providerId.slice(0, 8)}` : 'Unassigned Provider');

        if (providerId && !providerRec) {
            providerMap.set(providerId, {
                id: providerId,
                name: providerName,
                company: null,
                city: trimOrNull(raw.city),
                state: trimOrNull(raw.state),
                status: 'active',
                source: 'trip_ref',
            });
        }

        const vehicleId = String(raw.vehicle_id ?? '').trim();
        const vehicleRec = vehicleId ? vehicleMap.get(vehicleId) : undefined;
        const vehicleName =
            vehicleRec?.name ||
            trimOrNull(raw.vehicle_name) ||
            (vehicleId ? `Vehicle ${vehicleId.slice(0, 8)}` : '—');
        const vehicleCategory =
            trimOrNull(raw.vehicle_category) ||
            vehicleRec?.category ||
            '—';
        const vehicleRegNo = vehicleRec?.registrationNo || '';

        if (vehicleId && !vehicleRec) {
            vehicleMap.set(vehicleId, {
                id: vehicleId,
                providerId: providerId || null,
                name: vehicleName,
                category: trimOrNull(raw.vehicle_category),
                registrationNo: null,
                city: trimOrNull(raw.city) || providerRec?.city || null,
                state: trimOrNull(raw.state) || providerRec?.state || null,
                status: 'active',
                source: 'trip_ref',
            });
        }

        const customerId = String(raw.customer_id ?? raw.consumer_id ?? '').trim();
        const userRec = customerId ? dataset.users.get(customerId) : undefined;
        const customerName =
            userRec?.name ||
            trimOrNull(raw.customer_name) ||
            (customerId ? `Customer ${customerId.slice(0, 8)}` : '—');

        const city = trimOrNull(raw.city) || vehicleRec?.city || providerRec?.city || null;
        const state = trimOrNull(raw.state) || vehicleRec?.state || providerRec?.state || null;

        const rawStatus = String(raw.status ?? 'pending').trim().toLowerCase() || 'pending';
        const status = normalizeTripStatus(rawStatus);
        const paymentStatus = trimOrNull(raw.payment_status)?.toLowerCase() || '';
        const paymentMethod = trimOrNull(raw.payment_method)?.toLowerCase() || '';
        const tripType = trimOrNull(raw.trip_type) || '';

        const amount = round2(num(raw.amount ?? raw.total_amount ?? raw.total_price ?? raw.fare));
        const taxAmount = round2(num(raw.tax_amount));

        let adminEarning = 0;
        let providerEarning = 0;
        if (status !== 'cancelled') {
            if (raw.platform_commission !== undefined && raw.platform_commission !== null) {
                adminEarning = round2(num(raw.platform_commission));
                providerEarning =
                    raw.provider_earning !== undefined && raw.provider_earning !== null
                        ? round2(num(raw.provider_earning))
                        : round2(Math.max(0, amount - adminEarning - taxAmount));
            } else if (raw.provider_earning !== undefined && raw.provider_earning !== null) {
                providerEarning = round2(num(raw.provider_earning));
                adminEarning = round2(Math.max(0, amount - providerEarning - taxAmount));
            } else if (status === 'completed' || paymentStatus === 'paid') {
                providerEarning = round2(Math.max(0, amount - taxAmount));
            }
        }

        out.push({
            id,
            tripNumber: String(raw.trip_number ?? raw.order_number ?? id),
            providerId,
            provider: providerName,
            providerCompany: providerRec?.company ?? null,
            providerSource: providerRec?.source ?? (providerId ? 'trip_ref' : 'unknown'),
            vehicleId,
            vehicleName,
            vehicleCategory,
            vehicleRegNo,
            customerId,
            customerName,
            customerPhone: userRec?.phone ?? null,
            city,
            state,
            zoneLabel: formatLocationLabel(city, state),
            status,
            rawStatus,
            paymentStatus,
            paymentMethod,
            tripType,
            amount,
            taxAmount,
            adminEarning,
            providerEarning,
            startsAt: trimOrNull(raw.starts_at),
            endsAt: trimOrNull(raw.ends_at),
            createdAt: trimOrNull(raw.created_at) || trimOrNull(raw.starts_at),
            source,
        });
    };

    for (const t of dataset.trips) ingest(t, 'trips');
    for (const o of dataset.rentalOrders) ingest(o, 'orders');

    return { trips: out, providerMap, vehicleMap };
}

function buildFilterOptions(
    providerMap: Map<string, RentalProviderRecord>,
    vehicleMap: Map<string, RentalVehicleRecord>,
    trips: NormalizedRentalTrip[],
    mode: 'trips' | 'vehicles' = 'trips',
): RentalFilterOptions {
    const providers = Array.from(providerMap.values())
        .map((p) => ({
            id: p.id,
            name: p.company ? `${p.name} (${p.company})` : p.name,
            company: p.company ?? null,
            city: p.city ?? null,
            state: p.state ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    const vehicles = Array.from(vehicleMap.values())
        .map((v) => ({
            id: v.id,
            name: v.registrationNo ? `${v.name} (${v.registrationNo})` : v.name,
            category: v.category ?? null,
            registrationNo: v.registrationNo ?? null,
            providerId: v.providerId ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    const catSet = new Set<string>();
    for (const v of vehicleMap.values()) {
        if (v.category && v.category !== '—') catSet.add(v.category);
    }
    for (const t of trips) {
        if (t.vehicleCategory && t.vehicleCategory !== '—') catSet.add(t.vehicleCategory);
    }
    const categories = Array.from(catSet).sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );

    const paymentSet = new Set<string>();
    for (const t of trips) {
        if (t.paymentMethod) paymentSet.add(t.paymentMethod);
    }
    const paymentMethods = Array.from(paymentSet).sort((a, b) =>
        a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );

    let statuses: string[];
    if (mode === 'vehicles') {
        const sSet = new Set<string>();
        for (const v of vehicleMap.values()) {
            if (v.status) sSet.add(v.status.toLowerCase());
        }
        statuses = sSet.size > 0 ? Array.from(sSet).sort() : ['active', 'inactive'];
    } else {
        const sSet = new Set<string>(['pending', 'ongoing', 'completed', 'cancelled']);
        for (const t of trips) {
            if (t.status) sSet.add(t.status);
        }
        statuses = Array.from(sSet);
    }

    return { providers, vehicles, categories, statuses, paymentMethods };
}

function filterNormalizedTrips(
    trips: NormalizedRentalTrip[],
    query: RentalReportQuery,
    options?: { skipStatus?: boolean; skipPaymentMethod?: boolean; skipSearch?: boolean },
): NormalizedRentalTrip[] {
    const { fromIso, toIso } = lagosDateRangeBounds(query.from, query.to);
    const fromMs = fromIso ? Date.parse(fromIso) : null;
    const toMs = toIso ? Date.parse(toIso) : null;
    const zBounds = zoneBounds(query);
    const providerId = query.providerId && query.providerId !== 'all' ? query.providerId : undefined;
    const vehicleId = query.vehicleId && query.vehicleId !== 'all' ? query.vehicleId : undefined;
    const category = query.category && query.category !== 'all' ? query.category.toLowerCase() : undefined;
    const status = !options?.skipStatus && query.status && query.status !== 'all'
        ? normalizeTripStatus(query.status)
        : undefined;
    const paymentMethod = !options?.skipPaymentMethod && query.paymentMethod && query.paymentMethod !== 'all'
        ? query.paymentMethod.toLowerCase()
        : undefined;
    const paymentStatus = query.paymentStatus && query.paymentStatus !== 'all'
        ? query.paymentStatus.toLowerCase()
        : undefined;
    const q = !options?.skipSearch && query.search ? query.search.toLowerCase() : undefined;

    return trips.filter((t) => {
        if (fromMs !== null || toMs !== null) {
            const ts = t.createdAt ? Date.parse(t.createdAt) : NaN;
            if (Number.isNaN(ts)) return false;
            if (fromMs !== null && ts < fromMs) return false;
            if (toMs !== null && ts > toMs) return false;
        }
        if (!matchesLocation(t.city, t.state, zBounds)) return false;
        if (providerId && t.providerId !== providerId) return false;
        if (vehicleId && t.vehicleId !== vehicleId) return false;
        if (category && t.vehicleCategory.toLowerCase() !== category) return false;
        if (status && t.status !== status) return false;
        if (paymentMethod && t.paymentMethod.toLowerCase() !== paymentMethod) return false;
        if (paymentStatus && t.paymentStatus.toLowerCase() !== paymentStatus) return false;
        if (q) {
            const hay = [
                t.tripNumber,
                t.id,
                t.provider,
                t.vehicleName,
                t.vehicleCategory,
                t.vehicleRegNo,
                t.customerName,
                t.zoneLabel,
                t.status,
                t.paymentStatus,
                t.paymentMethod,
            ]
                .join(' ')
                .toLowerCase();
            if (!hay.includes(q)) return false;
        }
        return true;
    });
}

function buildMeta(dataset: RentalDataset, filteredCount: number): {
    dataSource: 'trips' | 'rental_vehicles' | 'empty';
    tripRowCount: number;
    providerCount: number;
    vehicleCount: number;
    hasData: boolean;
    taxesConfigured: boolean;
} {
    const tripRowCount = dataset.trips.length + dataset.rentalOrders.length;
    return {
        dataSource: tripRowCount > 0 ? 'trips' : dataset.vehicles.length > 0 ? 'rental_vehicles' : 'empty',
        tripRowCount,
        providerCount: dataset.providers.length,
        vehicleCount: dataset.vehicles.length,
        hasData: filteredCount > 0,
        taxesConfigured: dataset.taxesConfigured,
    };
}

export function buildRentalTransactionReport(dataset: RentalDataset, query: RentalReportQuery) {
    const { trips, providerMap, vehicleMap } = normalizeDatasetTrips(dataset);
    const filtered = filterNormalizedTrips(trips, query);

    const kpis = {
        totalTransactions: filtered.length,
        completedCount: filtered.filter((t) => t.status === 'completed').length,
        completedTransaction: round2(
            filtered
                .filter((t) => t.status === 'completed' || t.paymentStatus === 'paid')
                .reduce((sum, t) => sum + t.amount, 0),
        ),
        totalGrossAmount: round2(filtered.reduce((sum, t) => sum + t.amount, 0)),
        adminEarning: round2(filtered.reduce((sum, t) => sum + t.adminEarning, 0)),
        providerEarning: round2(filtered.reduce((sum, t) => sum + t.providerEarning, 0)),
        totalTax: round2(filtered.reduce((sum, t) => sum + t.taxAmount, 0)),
    };

    const sortKey = query.sortBy || 'created_at';
    const sortDir = query.sortDir || 'desc';

    const mapped = filtered.map((t) => ({
        id: t.id,
        trip_id: t.tripNumber,
        tripId: t.tripNumber,
        provider_id: t.providerId || null,
        provider: t.provider,
        provider_name: t.provider,
        vehicle: t.vehicleName,
        customer: t.customerName,
        zone: t.zoneLabel,
        amount: t.amount,
        total_amount: t.amount,
        completed_amount: t.status === 'completed' || t.paymentStatus === 'paid' ? t.amount : 0,
        admin_earning: t.adminEarning,
        provider_earning: t.providerEarning,
        tax_amount: t.taxAmount,
        payment_method: t.paymentMethod || '—',
        payment_status: t.paymentStatus || '—',
        status: t.status,
        created_at: t.createdAt,
    }));

    mapped.sort((a, b) => {
        const keyMap: Record<string, keyof (typeof mapped)[0]> = {
            trip_id: 'trip_id',
            provider: 'provider',
            vehicle: 'vehicle',
            customer: 'customer',
            zone: 'zone',
            amount: 'amount',
            admin_earning: 'admin_earning',
            provider_earning: 'provider_earning',
            payment_method: 'payment_method',
            payment_status: 'payment_status',
            status: 'status',
            created_at: 'created_at',
        };
        const k = keyMap[sortKey] || 'created_at';
        return compareValues(a[k], b[k], sortDir);
    });

    const { rows, pagination } = paginateRows(mapped, query);
    const indexedRows = rows.map((r, i) => ({
        sl: (pagination.page - 1) * pagination.limit + i + 1,
        ...r,
    }));

    return {
        success: true as const,
        data: indexedRows,
        kpis,
        pagination,
        filterOptions: buildFilterOptions(providerMap, vehicleMap, trips, 'trips'),
        meta: buildMeta(dataset, filtered.length),
    };
}

export function buildRentalVehicleReport(dataset: RentalDataset, query: RentalReportQuery) {
    const { trips, providerMap, vehicleMap } = normalizeDatasetTrips(dataset);

    // Scope trips by date/zone/provider/category/vehicle/paymentMethod for vehicle performance metrics
    const scopedTrips = filterNormalizedTrips(trips, query, { skipStatus: true, skipSearch: true });

    const tripStats = new Map<
        string,
        {
            bookings: number;
            completedBookings: number;
            cancelledBookings: number;
            grossEarning: number;
            adminCommission: number;
            lastTripAt: string | null;
        }
    >();

    for (const t of scopedTrips) {
        if (!t.vehicleId) continue;
        const cur = tripStats.get(t.vehicleId) ?? {
            bookings: 0,
            completedBookings: 0,
            cancelledBookings: 0,
            grossEarning: 0,
            adminCommission: 0,
            lastTripAt: null,
        };
        cur.bookings += 1;
        if (t.status === 'completed') {
            cur.completedBookings += 1;
            cur.grossEarning = round2(cur.grossEarning + t.amount);
            cur.adminCommission = round2(cur.adminCommission + t.adminEarning);
        } else if (t.status === 'cancelled') {
            cur.cancelledBookings += 1;
        }
        if (t.createdAt && (!cur.lastTripAt || t.createdAt > cur.lastTripAt)) {
            cur.lastTripAt = t.createdAt;
        }
        tripStats.set(t.vehicleId, cur);
    }

    const zBounds = zoneBounds(query);
    const providerIdFilter = query.providerId && query.providerId !== 'all' ? query.providerId : undefined;
    const vehicleIdFilter = query.vehicleId && query.vehicleId !== 'all' ? query.vehicleId : undefined;
    const categoryFilter = query.category && query.category !== 'all' ? query.category.toLowerCase() : undefined;
    const statusFilter = query.status && query.status !== 'all' ? query.status.toLowerCase() : undefined;
    const searchQ = query.search ? query.search.toLowerCase() : undefined;

    const allVehicles = Array.from(vehicleMap.values())
        .map((v) => {
            const p = v.providerId ? providerMap.get(v.providerId) : undefined;
            const city = v.city || p?.city || null;
            const state = v.state || p?.state || null;
            const stats = tripStats.get(v.id);
            const status = (v.status || 'active').toLowerCase();
            return {
                id: v.id,
                source: v.source,
                vehicle: v.name,
                vehicle_name: v.name,
                registration_no: v.registrationNo || '—',
                category: v.category || '—',
                provider_id: v.providerId || null,
                provider: p ? (p.company ? `${p.name} (${p.company})` : p.name) : '—',
                city,
                state,
                zone: formatLocationLabel(city, state),
                status,
                trips: stats?.bookings ?? 0,
                trip_count: stats?.bookings ?? 0,
                completed_trips: stats?.completedBookings ?? 0,
                cancelled_trips: stats?.cancelledBookings ?? 0,
                earning: stats?.grossEarning ?? 0,
                total_earning: stats?.grossEarning ?? 0,
                admin_commission: stats?.adminCommission ?? 0,
                last_trip_at: stats?.lastTripAt ?? null,
            };
        })
        .filter((row) => {
            if (!matchesLocation(row.city, row.state, zBounds)) return false;
            if (providerIdFilter && row.provider_id !== providerIdFilter) return false;
            if (vehicleIdFilter && row.id !== vehicleIdFilter) return false;
            if (categoryFilter && row.category.toLowerCase() !== categoryFilter) return false;
            if (statusFilter && row.status !== statusFilter) return false;
            if (searchQ) {
                const hay = [
                    row.vehicle,
                    row.registration_no,
                    row.category,
                    row.provider,
                    row.zone,
                    row.status,
                ]
                    .join(' ')
                    .toLowerCase();
                if (!hay.includes(searchQ)) return false;
            }
            return true;
        });

    const totalVehicles = allVehicles.length;
    const activeVehicles = allVehicles.filter((v) => v.status === 'active').length;
    const totalBookings = allVehicles.reduce((s, v) => s + v.trips, 0);
    const totalEarnings = round2(allVehicles.reduce((s, v) => s + v.earning, 0));

    const kpis = {
        totalVehicles,
        activeVehicles,
        totalBookings,
        totalEarnings,
        averageEarningPerVehicle: totalVehicles > 0 ? round2(totalEarnings / totalVehicles) : 0,
    };

    const sortKey = query.sortBy || 'earning';
    const sortDir = query.sortDir || 'desc';
    allVehicles.sort((a, b) => {
        const keyMap: Record<string, keyof (typeof allVehicles)[0]> = {
            vehicle: 'vehicle',
            category: 'category',
            provider: 'provider',
            zone: 'zone',
            status: 'status',
            trips: 'trips',
            completed_trips: 'completed_trips',
            earning: 'earning',
            last_trip_at: 'last_trip_at',
        };
        const k = keyMap[sortKey] || 'earning';
        return compareValues(a[k], b[k], sortDir);
    });

    const { rows, pagination } = paginateRows(allVehicles, query);
    const indexedRows = rows.map((r, i) => ({
        sl: (pagination.page - 1) * pagination.limit + i + 1,
        ...r,
    }));

    return {
        success: true as const,
        data: indexedRows,
        kpis,
        pagination,
        filterOptions: buildFilterOptions(providerMap, vehicleMap, trips, 'vehicles'),
        meta: buildMeta(dataset, allVehicles.length),
    };
}

export function buildRentalProviderWiseReport(dataset: RentalDataset, query: RentalReportQuery) {
    const { trips, providerMap, vehicleMap } = normalizeDatasetTrips(dataset);
    const filteredTrips = filterNormalizedTrips(trips, query, { skipSearch: true });

    const vehicleCountByProvider = new Map<string, number>();
    for (const v of vehicleMap.values()) {
        if (!v.providerId) continue;
        vehicleCountByProvider.set(v.providerId, (vehicleCountByProvider.get(v.providerId) ?? 0) + 1);
    }

    const statsByProvider = new Map<
        string,
        {
            providerId: string;
            provider: string;
            company: string | null;
            city: string | null;
            state: string | null;
            source: string;
            trips: number;
            completedTrips: number;
            cancelledTrips: number;
            grossAmount: number;
            adminEarning: number;
            providerEarning: number;
            taxAmount: number;
        }
    >();

    const hasTripLevelFilter = Boolean(
        (query.status && query.status !== 'all') ||
        (query.paymentMethod && query.paymentMethod !== 'all'),
    );

    if (!hasTripLevelFilter) {
        for (const p of providerMap.values()) {
            statsByProvider.set(p.id, {
                providerId: p.id,
                provider: p.company ? `${p.name} (${p.company})` : p.name,
                company: p.company ?? null,
                city: p.city ?? null,
                state: p.state ?? null,
                source: p.source,
                trips: 0,
                completedTrips: 0,
                cancelledTrips: 0,
                grossAmount: 0,
                adminEarning: 0,
                providerEarning: 0,
                taxAmount: 0,
            });
        }
    }

    for (const t of filteredTrips) {
        const key = t.providerId || `unassigned:${t.provider}`;
        const p = t.providerId ? providerMap.get(t.providerId) : undefined;
        const cur = statsByProvider.get(key) ?? {
            providerId: t.providerId || '',
            provider: p ? (p.company ? `${p.name} (${p.company})` : p.name) : t.provider,
            company: p?.company ?? t.providerCompany,
            city: t.city || p?.city || null,
            state: t.state || p?.state || null,
            source: p?.source ?? t.providerSource,
            trips: 0,
            completedTrips: 0,
            cancelledTrips: 0,
            grossAmount: 0,
            adminEarning: 0,
            providerEarning: 0,
            taxAmount: 0,
        };
        cur.trips += 1;
        if (t.status === 'completed') cur.completedTrips += 1;
        if (t.status === 'cancelled') cur.cancelledTrips += 1;
        cur.grossAmount = round2(cur.grossAmount + t.amount);
        cur.adminEarning = round2(cur.adminEarning + t.adminEarning);
        cur.providerEarning = round2(cur.providerEarning + t.providerEarning);
        cur.taxAmount = round2(cur.taxAmount + t.taxAmount);
        statsByProvider.set(key, cur);
    }

    const zBounds = zoneBounds(query);
    const providerIdFilter = query.providerId && query.providerId !== 'all' ? query.providerId : undefined;
    const searchQ = query.search ? query.search.toLowerCase() : undefined;

    const allRows = Array.from(statsByProvider.values())
        .map((r) => ({
            id: r.providerId || r.provider,
            provider_id: r.providerId || null,
            provider_source: r.source,
            provider: r.provider,
            zone: formatLocationLabel(r.city, r.state),
            city: r.city,
            state: r.state,
            vehicles: r.providerId ? (vehicleCountByProvider.get(r.providerId) ?? 0) : 0,
            trips: r.trips,
            total_trips: r.trips,
            totalTrips: r.trips,
            completed_trips: r.completedTrips,
            cancelled_trips: r.cancelledTrips,
            total_amount: r.grossAmount,
            totalAmount: r.grossAmount,
            admin_earning: r.adminEarning,
            provider_earning: r.providerEarning,
            tax_amount: r.taxAmount,
        }))
        .filter((row) => {
            if (!matchesLocation(row.city, row.state, zBounds)) return false;
            if (providerIdFilter && row.provider_id !== providerIdFilter) return false;
            if (searchQ) {
                const hay = [row.provider, row.zone].join(' ').toLowerCase();
                if (!hay.includes(searchQ)) return false;
            }
            return true;
        });

    const kpis = {
        totalProviders: allRows.length,
        totalBookings: allRows.reduce((s, r) => s + r.trips, 0),
        grossBookingValue: round2(allRows.reduce((s, r) => s + r.total_amount, 0)),
        adminCommission: round2(allRows.reduce((s, r) => s + r.admin_earning, 0)),
        providerEarnings: round2(allRows.reduce((s, r) => s + r.provider_earning, 0)),
    };

    const sortKey = query.sortBy || 'total_amount';
    const sortDir = query.sortDir || 'desc';
    allRows.sort((a, b) => {
        const keyMap: Record<string, keyof (typeof allRows)[0]> = {
            provider: 'provider',
            zone: 'zone',
            vehicles: 'vehicles',
            trips: 'trips',
            completed_trips: 'completed_trips',
            cancelled_trips: 'cancelled_trips',
            total_amount: 'total_amount',
            admin_earning: 'admin_earning',
            provider_earning: 'provider_earning',
        };
        const k = keyMap[sortKey] || 'total_amount';
        return compareValues(a[k], b[k], sortDir);
    });

    const { rows, pagination } = paginateRows(allRows, query);
    const indexedRows = rows.map((r, i) => ({
        sl: (pagination.page - 1) * pagination.limit + i + 1,
        ...r,
    }));

    return {
        success: true as const,
        data: indexedRows,
        kpis,
        pagination,
        filterOptions: buildFilterOptions(providerMap, vehicleMap, trips, 'trips'),
        meta: buildMeta(dataset, allRows.length),
    };
}

export function buildRentalTripReport(dataset: RentalDataset, query: RentalReportQuery) {
    const { trips, providerMap, vehicleMap } = normalizeDatasetTrips(dataset);
    const filtered = filterNormalizedTrips(trips, query);

    const kpis = {
        totalTrips: filtered.length,
        pendingTrips: filtered.filter((t) => t.status === 'pending').length,
        ongoingTrips: filtered.filter((t) => t.status === 'ongoing').length,
        completedTrips: filtered.filter((t) => t.status === 'completed').length,
        cancelledTrips: filtered.filter((t) => t.status === 'cancelled').length,
        totalFareAmount: round2(filtered.reduce((s, t) => s + t.amount, 0)),
    };

    const mapped = filtered.map((t) => ({
        id: t.id,
        trip_id: t.tripNumber,
        tripId: t.tripNumber,
        provider_id: t.providerId || null,
        provider: t.provider,
        vehicle_id: t.vehicleId || null,
        vehicle: t.vehicleName,
        vehicle_category: t.vehicleCategory,
        customer_id: t.customerId || null,
        customer: t.customerName,
        customer_phone: t.customerPhone || '—',
        zone: t.zoneLabel,
        trip_type: t.tripType || '—',
        starts_at: t.startsAt,
        ends_at: t.endsAt,
        amount: t.amount,
        total_amount: t.amount,
        payment_method: t.paymentMethod || '—',
        payment_status: t.paymentStatus || '—',
        paymentStatus: t.paymentStatus || '—',
        status: t.status,
        created_at: t.createdAt,
    }));

    const sortKey = query.sortBy || 'created_at';
    const sortDir = query.sortDir || 'desc';
    mapped.sort((a, b) => {
        const keyMap: Record<string, keyof (typeof mapped)[0]> = {
            trip_id: 'trip_id',
            customer: 'customer',
            provider: 'provider',
            vehicle: 'vehicle',
            zone: 'zone',
            amount: 'amount',
            payment_method: 'payment_method',
            payment_status: 'payment_status',
            status: 'status',
            starts_at: 'starts_at',
            created_at: 'created_at',
        };
        const k = keyMap[sortKey] || 'created_at';
        return compareValues(a[k], b[k], sortDir);
    });

    const { rows, pagination } = paginateRows(mapped, query);
    const indexedRows = rows.map((r, i) => ({
        sl: (pagination.page - 1) * pagination.limit + i + 1,
        ...r,
    }));

    return {
        success: true as const,
        data: indexedRows,
        kpis,
        pagination,
        filterOptions: buildFilterOptions(providerMap, vehicleMap, trips, 'trips'),
        meta: buildMeta(dataset, filtered.length),
    };
}

export function buildRentalProviderWiseTaxesReport(dataset: RentalDataset, query: RentalReportQuery) {
    const { trips, providerMap, vehicleMap } = normalizeDatasetTrips(dataset);
    // Exclude cancelled trips from taxable totals unless explicitly queried
    const baseFiltered = filterNormalizedTrips(trips, query, { skipSearch: true }).filter(
        (t) => query.status ? true : t.status !== 'cancelled',
    );

    const map = new Map<
        string,
        {
            providerId: string;
            provider: string;
            source: string;
            city: string | null;
            state: string | null;
            tripsCount: number;
            grossAmount: number;
            taxAmount: number;
        }
    >();

    for (const t of baseFiltered) {
        const key = t.providerId || `unassigned:${t.provider}`;
        const p = t.providerId ? providerMap.get(t.providerId) : undefined;
        const cur = map.get(key) ?? {
            providerId: t.providerId || '',
            provider: p ? (p.company ? `${p.name} (${p.company})` : p.name) : t.provider,
            source: p?.source ?? t.providerSource,
            city: t.city || p?.city || null,
            state: t.state || p?.state || null,
            tripsCount: 0,
            grossAmount: 0,
            taxAmount: 0,
        };
        cur.tripsCount += 1;
        cur.grossAmount = round2(cur.grossAmount + t.amount);
        cur.taxAmount = round2(cur.taxAmount + t.taxAmount);
        map.set(key, cur);
    }

    const searchQ = query.search ? query.search.toLowerCase() : undefined;
    const allRows = Array.from(map.values())
        .map((r) => ({
            id: r.providerId || r.provider,
            provider_id: r.providerId || null,
            provider_source: r.source,
            provider: r.provider,
            zone: formatLocationLabel(r.city, r.state),
            trips: r.tripsCount,
            orders: r.tripsCount,
            total_amount: r.grossAmount,
            totalAmount: r.grossAmount,
            tax_amount: r.taxAmount,
            taxAmount: r.taxAmount,
            effective_tax_rate: r.grossAmount > 0 ? round2((r.taxAmount / r.grossAmount) * 100) : 0,
        }))
        .filter((row) => {
            if (!searchQ) return true;
            const hay = [row.provider, row.zone].join(' ').toLowerCase();
            return hay.includes(searchQ);
        });

    const kpis = {
        totalProviders: allRows.length,
        totalTrips: allRows.reduce((s, r) => s + r.trips, 0),
        totalTaxableAmount: round2(allRows.reduce((s, r) => s + r.total_amount, 0)),
        totalTaxAmount: round2(allRows.reduce((s, r) => s + r.tax_amount, 0)),
    };

    const sortKey = query.sortBy || 'tax_amount';
    const sortDir = query.sortDir || 'desc';
    allRows.sort((a, b) => {
        const keyMap: Record<string, keyof (typeof allRows)[0]> = {
            provider: 'provider',
            zone: 'zone',
            trips: 'trips',
            total_amount: 'total_amount',
            tax_amount: 'tax_amount',
            effective_tax_rate: 'effective_tax_rate',
        };
        const k = keyMap[sortKey] || 'tax_amount';
        return compareValues(a[k], b[k], sortDir);
    });

    const { rows, pagination } = paginateRows(allRows, query);
    const indexedRows = rows.map((r, i) => ({
        sl: (pagination.page - 1) * pagination.limit + i + 1,
        ...r,
    }));

    return {
        success: true as const,
        data: indexedRows,
        kpis,
        pagination,
        filterOptions: buildFilterOptions(providerMap, vehicleMap, trips, 'trips'),
        meta: buildMeta(dataset, allRows.length),
    };
}

export function buildRentalDashboardSummary(
    dataset: RentalDataset,
    opts: { zone?: string; range?: string; now?: Date } = {},
) {
    const { trips, providerMap, vehicleMap } = normalizeDatasetTrips(dataset);
    const now = opts.now ?? new Date();

    let from: string | undefined;
    const range = (opts.range || 'year').toLowerCase();
    if (range === 'today' || range === 'day') {
        from = lagosPeriodStartIso('day', now);
    } else if (range === '7d' || range === 'last_7_days' || range === 'week') {
        from = lagosPeriodStartIso('last_7_days', now);
    } else if (range === '30d' || range === 'last_30_days') {
        from = lagosPeriodStartIso('last_30_days', now);
    } else if (range === 'month' || range === 'this_month') {
        from = lagosPeriodStartIso('month', now);
    } else if (range === 'year' || range === 'this_year') {
        from = lagosPeriodStartIso('year', now);
    } else if (range === 'all' || range === 'all_time') {
        from = undefined;
    } else {
        from = lagosPeriodStartIso('year', now);
    }

    const filteredTrips = filterNormalizedTrips(trips, {
        zone: opts.zone,
        from,
    });

    const zBounds = zoneBounds({ zone: opts.zone });
    const scopedProviders = Array.from(providerMap.values()).filter((p) =>
        matchesLocation(p.city, p.state, zBounds),
    );
    const scopedVehicles = Array.from(vehicleMap.values()).filter((v) =>
        matchesLocation(v.city, v.state, zBounds),
    );

    const pending = filteredTrips.filter((t) => t.status === 'pending').length;
    const ongoing = filteredTrips.filter((t) => t.status === 'ongoing').length;
    const completed = filteredTrips.filter((t) => t.status === 'completed').length;
    const cancelled = filteredTrips.filter((t) => t.status === 'cancelled').length;

    const completedTrips = filteredTrips.filter((t) => t.status === 'completed' || t.paymentStatus === 'paid');
    const grossEarnings = round2(completedTrips.reduce((s, t) => s + t.amount, 0));
    const adminCommission = round2(completedTrips.reduce((s, t) => s + t.adminEarning, 0));
    const providerEarnings = round2(completedTrips.reduce((s, t) => s + t.providerEarning, 0));

    const hourlyTrips = filteredTrips.filter((t) => t.tripType.toLowerCase().includes('hour')).length;
    const distanceTrips = filteredTrips.filter((t) => t.tripType.toLowerCase().includes('distance')).length;
    const perDayTrips = filteredTrips.filter((t) => {
        const tt = t.tripType.toLowerCase();
        return tt.includes('day') || tt.includes('daily');
    }).length;
    const otherTrips = Math.max(0, filteredTrips.length - hourlyTrips - distanceTrips - perDayTrips);

    const dayMap = new Map<string, number>();
    for (const t of completedTrips) {
        const key = lagosDateKey(t.createdAt);
        if (!key) continue;
        dayMap.set(key, round2((dayMap.get(key) ?? 0) + t.amount));
    }
    const salesSeries = Array.from(dayMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, gross]) => ({ date, label: date.slice(5), gross }));

    const customerMap = new Map<string, { id: string; name: string; trips: number }>();
    const providerCountMap = new Map<string, { id: string; name: string; trips: number }>();
    for (const t of filteredTrips) {
        if (t.customerId) {
            const existing = customerMap.get(t.customerId) ?? {
                id: t.customerId,
                name: t.customerName,
                trips: 0,
            };
            existing.trips += 1;
            customerMap.set(t.customerId, existing);
        }
        if (t.providerId) {
            const existing = providerCountMap.get(t.providerId) ?? {
                id: t.providerId,
                name: t.provider,
                trips: 0,
            };
            existing.trips += 1;
            providerCountMap.set(t.providerId, existing);
        }
    }

    const topCustomers = Array.from(customerMap.values())
        .sort((a, b) => b.trips - a.trips)
        .slice(0, 5);
    const topProviders = Array.from(providerCountMap.values())
        .sort((a, b) => b.trips - a.trips)
        .slice(0, 5);

    return {
        success: true as const,
        data: {
            total_trips: filteredTrips.length,
            trip_status: { pending, ongoing, completed, cancelled },
            total_providers: scopedProviders.length,
            total_vehicles: scopedVehicles.length,
            gross_earnings: grossEarnings,
            admin_commission: adminCommission,
            provider_earnings: providerEarnings,
            hourly_trips: hourlyTrips,
            distance_trips: distanceTrips,
            per_day_trips: perDayTrips,
            other_trips: otherTrips,
            top_customers: topCustomers,
            top_providers: topProviders,
            salesSeries,
            zone: opts.zone || 'all',
            range,
        },
    };
}

export function buildRentalTripsList(dataset: RentalDataset, query: RentalReportQuery) {
    const result = buildRentalTripReport(dataset, query);
    const rows = result.data.map((r) => ({
        ...r,
        total_price: r.amount,
        total_amount: r.amount,
    }));
    return {
        success: true as const,
        data: rows,
        kpis: result.kpis,
        pagination: result.pagination,
        filterOptions: result.filterOptions,
    };
}

export async function fetchRentalTransactionReport(query: RentalReportQuery) {
    const dataset = await loadRentalDataset();
    return buildRentalTransactionReport(dataset, query);
}

export async function fetchRentalVehicleReport(query: RentalReportQuery) {
    const dataset = await loadRentalDataset();
    return buildRentalVehicleReport(dataset, query);
}

export async function fetchRentalProviderWiseReport(query: RentalReportQuery) {
    const dataset = await loadRentalDataset();
    return buildRentalProviderWiseReport(dataset, query);
}

export async function fetchRentalTripReport(query: RentalReportQuery) {
    const dataset = await loadRentalDataset();
    return buildRentalTripReport(dataset, query);
}

export async function fetchRentalProviderWiseTaxesReport(query: RentalReportQuery) {
    const dataset = await loadRentalDataset();
    return buildRentalProviderWiseTaxesReport(dataset, query);
}

export async function fetchRentalDashboardSummary(opts: { zone?: string; range?: string } = {}) {
    const dataset = await loadRentalDataset();
    return buildRentalDashboardSummary(dataset, opts);
}

export async function fetchRentalTripsList(query: RentalReportQuery) {
    const dataset = await loadRentalDataset();
    return buildRentalTripsList(dataset, query);
}
