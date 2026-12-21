import axios from 'axios';
import dotenv from 'dotenv';
import { haversineDistanceKm } from '../../common/utils/geo.util';
import { MAX_ACTIVE_COURIER_ORDERS } from '../../common/constants/dispatch';
import {
    DEFAULT_PRICING,
    computeDeliveryFee,
    sanitizePricingConfig,
    type PricingConfig,
    type VehiclePricing,
} from '../../common/utils/deliveryPricing';
import { supabase } from '../../config/supabase';

dotenv.config();

export const BASE_DELIVERY_FEE = 1500;
export const BASE_BICYCLE_FEE = 1000;
export const PER_KM_DELIVERY_FEE = 100;
export const DELIVERY_SURCHARGE = 300;
export const COURIER_EARNING_SHARE = 0.8;
export const MAX_NEAREST_COURIER_PICKUP_KM = 22;
export const MAX_BICYCLE_PICKUP_KM = 10;
/** Urban motorcycle courier average including traffic (used for POS ETA). */
export const COURIER_AVG_SPEED_KMH = 22;
/** Minutes assumed when pickup is a flat fee (no live courier GPS distance). */
export const FLAT_PICKUP_ETA_MINUTES = 8;
/** Dwell time at each store pickup stop. */
export const STORE_STOP_ETA_MINUTES = 4;
/** Customer handoff buffer. */
export const DROPOFF_HANDOFF_ETA_MINUTES = 3;

export type DeliveryRideType = 'bike' | 'bicycle';

export function normalizeRideType(raw?: unknown): DeliveryRideType {
    const clean = String(raw ?? '').trim().toLowerCase();
    if (clean === 'bicycle' || clean === 'cycle') return 'bicycle';
    return 'bike';
}

const PRICING_TTL_MS = 60 * 1000;
const DISTANCE_CACHE_TTL_MS = 5 * 60 * 1000;
const DISTANCE_CACHE_MAX_ENTRIES = 1000;

export type LatLng = { lat: number; lng: number };

export type TwoLegPricing = {
    pickupDistanceKm: number;
    dropoffDistanceKm: number;
    totalDistanceKm: number;
    /** Courier→store leg amount (distance-priced or flat fallback). */
    pickupFee: number;
    /** Store→customer leg amount (always distance-priced). */
    dropoffFee: number;
    /** Full delivery fee = pickupFee + dropoffFee (then max-capped). */
    fee: number;
    courierEarning: number;
    includesPickupLeg: boolean;
    usedPickupFlatFee?: boolean;
    pickupFlatFee?: number;
};

export type MultiStoreStop = {
    id: string;
    name: string;
    point: LatLng;
};

export type MultiStoreLeg = {
    kind: 'pickup' | 'inter_store' | 'dropoff';
    from_label: string;
    to_label: string;
    from_merchant_id?: string;
    to_merchant_id?: string;
    distance_km: number;
    fee: number;
};

export type MultiStorePricing = {
    /** Pickup order: closest-to-courier first (fallback without GPS: end at closest-to-customer). */
    orderedStores: Array<
        MultiStoreStop & {
            sequence: number;
            distance_to_customer_km: number;
            distance_to_courier_km?: number | null;
        }
    >;
    legs: MultiStoreLeg[];
    pickupFee: number;
    interStoreFee: number;
    dropoffFee: number;
    fee: number;
    courierEarning: number;
    pickupDistanceKm: number;
    interStoreDistanceKm: number;
    dropoffDistanceKm: number;
    totalDistanceKm: number;
    includesPickupLeg: boolean;
    usedPickupFlatFee: boolean;
    pickupFlatFee: number;
    /** Estimated minutes from trip distance + store stops. */
    etaMinutes: number;
    /** Per-store fee share so multi POS orders do not each charge a full trip. */
    allocations: Array<{ merchant_id: string; fee: number }>;
};

export type RankedCourierCandidate = {
    courierId: string;
    userId: string | null;
    name: string | null;
    vehicleType: string | null;
    location: LatLng;
    straightLineKm: number;
    activeCount: number;
    rating: number;
    ageMinutes: number;
    score: number;
};

const ACTIVE_DISPATCH_STATUSES = [
    'ready_for_pickup',
    'accepted',
    'preparing',
    'picked_up',
    'on_the_way',
];

const MAX_ACTIVE_ORDERS_FOR_RANKING = MAX_ACTIVE_COURIER_ORDERS;

export function isValidLatLng(point: unknown): point is LatLng {
    if (!point || typeof point !== 'object') return false;
    const candidate = point as Record<string, unknown>;
    const lat = candidate.lat;
    const lng = candidate.lng;
    return (
        typeof lat === 'number' &&
        typeof lng === 'number' &&
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        Math.abs(lat) <= 90 &&
        Math.abs(lng) <= 180 &&
        !(lat === 0 && lng === 0)
    );
}

export function parseLatLng(lat: unknown, lng: unknown): LatLng | null {
    if (
        lat === null ||
        lat === undefined ||
        lat === '' ||
        lng === null ||
        lng === undefined ||
        lng === ''
    ) {
        return null;
    }
    const parsed = { lat: Number(lat), lng: Number(lng) };
    return isValidLatLng(parsed) ? parsed : null;
}

function round2(n: number): number {
    return Math.round(n * 100) / 100;
}

/** Travel + stop buffers from the priced trip distance. */
export function estimateCourierEtaMinutes(input: {
    totalDistanceKm: number;
    storeCount: number;
    usedPickupFlatFee?: boolean;
}): number {
    const distanceKm = Math.max(0, Number(input.totalDistanceKm) || 0);
    const stores = Math.max(1, Math.floor(Number(input.storeCount) || 1));
    const travelMinutes = (distanceKm / COURIER_AVG_SPEED_KMH) * 60;
    const flatPickupBuffer = input.usedPickupFlatFee ? FLAT_PICKUP_ETA_MINUTES : 0;
    const stopBuffer = stores * STORE_STOP_ETA_MINUTES;
    const total = travelMinutes + flatPickupBuffer + stopBuffer + DROPOFF_HANDOFF_ETA_MINUTES;
    return Math.max(5, Math.round(total));
}

export class LocationService {
    private readonly googleMapsApiKey =
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY ||
        '';

    private readonly distanceCache = new Map<string, { distanceKm: number; expiresAt: number }>();

    private buildDistanceCacheKey(origin: LatLng, destination: LatLng): string {
        return `${origin.lat.toFixed(3)},${origin.lng.toFixed(3)}->${destination.lat.toFixed(3)},${destination.lng.toFixed(3)}`;
    }

    /**
     * Calculates the distance between two points in kilometers.
     * Uses Google Distance Matrix API for accurate road distance with a short-lived TTL cache.
     */
    async calculateDistance(
        origin: LatLng,
        destination: LatLng,
        options?: { useCache?: boolean },
    ): Promise<number> {
        const useCache = options?.useCache !== false;
        const cacheKey = this.buildDistanceCacheKey(origin, destination);

        if (useCache) {
            const cached = this.distanceCache.get(cacheKey);
            if (cached) {
                if (cached.expiresAt > Date.now()) {
                    return cached.distanceKm;
                }
                this.distanceCache.delete(cacheKey);
            }
        }

        let distanceKm: number | null = null;

        if (this.googleMapsApiKey) {
            try {
                const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${origin.lat},${origin.lng}&destinations=${destination.lat},${destination.lng}&key=${this.googleMapsApiKey}`;
                const response = await axios.get(url, { timeout: 5000 });

                if (response.data && response.data.rows?.[0]?.elements?.[0]?.status === 'OK') {
                    const element = response.data.rows[0].elements[0];
                    // Google returns distance in meters
                    distanceKm = element.distance.value / 1000;
                } else {
                    console.warn('Google Distance Matrix status not OK, falling back to Haversine');
                }
            } catch (error) {
                console.error('Google Distance Matrix API error, falling back to Haversine:', error);
            }
        }

        if (distanceKm === null) {
            distanceKm = haversineDistanceKm(origin, destination);
        }

        if (useCache) {
            if (this.distanceCache.size >= DISTANCE_CACHE_MAX_ENTRIES && !this.distanceCache.has(cacheKey)) {
                const oldestKey = this.distanceCache.keys().next().value;
                if (oldestKey !== undefined) {
                    this.distanceCache.delete(oldestKey);
                }
            }
            this.distanceCache.set(cacheKey, {
                distanceKm,
                expiresAt: Date.now() + DISTANCE_CACHE_TTL_MS,
            });
        }

        return distanceKm;
    }

    /** Distance × the vehicle's per-km rate from `vehicle_categories`, rounded to the nearest 50. */
    calculateDeliveryFee(
        distanceKm: number,
        options?: { vehicleType?: string | null } | DeliveryRideType,
    ): number {
        void this.refreshPricing();
        const vehicleType = typeof options === 'string' ? options : options?.vehicleType;
        return computeDeliveryFee(distanceKm, this.pricing, this.vehiclePricingFor(vehicleType));
    }

    /** Calculates the courier's share of a delivery fee (set by `courier_commission_percent`) rounded to 2 decimals. */
    calculateCourierEarning(deliveryFee: number): number {
        void this.refreshPricing();
        return round2(Math.max(0, Number(deliveryFee) || 0) * this.pricing.courierShare);
    }

    /** Live pricing in use right now: `delivery_config` merged with safe defaults. */
    getPricing(): PricingConfig {
        return this.pricing;
    }

    private pricing: PricingConfig = { ...DEFAULT_PRICING };
    private vehiclePricing: VehiclePricing[] = [];
    private pricingLoadedAt = 0;
    private pricingLoading: Promise<void> | null = null;

    private vehiclePricingFor(vehicleType?: string | null): VehiclePricing | null {
        const key = String(vehicleType ?? '').trim().toLowerCase();
        if (!key) return null;
        return this.vehiclePricing.find((v) => v.name === key) ?? null;
    }

    /** Flat POS courier→store amount for this vehicle, else the global `pickup_leg_flat_fee`. */
    posPickupFlatFee(vehicleType?: string | null): number {
        const own = this.vehiclePricingFor(vehicleType)?.posPickupFee;
        if (own != null && own > 0) return own;
        return Math.max(0, Number(this.pricing.pickupLegFlatFee) || 0);
    }

    /**
     * Reloads `delivery_config` and `vehicle_categories` at most once a minute.
     * The fee methods stay synchronous and use the last loaded values; a failed load keeps the previous ones.
     */
    async refreshPricing(force = false): Promise<void> {
        if (!force && Date.now() - this.pricingLoadedAt < PRICING_TTL_MS) return;
        if (this.pricingLoading) return this.pricingLoading;
        this.pricingLoading = (async () => {
            try {
                const [cfg, vehicles] = await Promise.all([
                    supabase.from('delivery_config').select('*').eq('id', 'default').maybeSingle(),
                    supabase.from('vehicle_categories').select('name, base_fee, per_km_charge, status'),
                ]);
                if (!cfg.error) this.pricing = sanitizePricingConfig(cfg.data as Record<string, unknown> | null);
                if (!vehicles.error) {
                    this.vehiclePricing = (vehicles.data || [])
                        .filter((v: any) => v.status !== false && Number(v.per_km_charge) > 0)
                        .map((v: any) => ({
                            name: String(v.name || '').trim().toLowerCase(),
                            perKmCharge: Number(v.per_km_charge),
                            // `vehicle_categories.base_fee` holds the vehicle's POS pickup fee.
                            posPickupFee: Number(v.base_fee) > 0 ? Number(v.base_fee) : null,
                        }))
                        .filter((v: VehiclePricing) => v.name);
                }
            } catch (err: any) {
                console.warn('[PRICING] Could not reload delivery config:', err?.message || err);
            } finally {
                this.pricingLoadedAt = Date.now();
                this.pricingLoading = null;
            }
        })();
        return this.pricingLoading;
    }

    /**
     * Two-leg delivery pricing. Full fee = pickup (courier→store) + dropoff (store→customer).
     * Pickup uses live courier GPS when that point is known. The flat pickup amount
     * (per vehicle, else `delivery_config.pickup_leg_flat_fee`) is only for a dashboard POS order,
     * where the assigned courier has no live location. It is the pickup leg alone, never the
     * whole delivery fee, and customer-app quotes leave it off.
     */
    async calculateTwoLegTrip(
        courierPoint: LatLng | null,
        merchantPoint: LatLng,
        customerPoint: LatLng,
        options?: {
            useCache?: boolean;
            vehicleType?: string | null;
            rideType?: DeliveryRideType;
            posPickupFlatFee?: boolean;
        },
    ): Promise<TwoLegPricing> {
        const vehicleType = options?.vehicleType ?? options?.rideType ?? null;
        await this.refreshPricing();
        let pickupRaw = 0;
        let dropoffRaw: number;
        let includesPickupLeg = false;

        if (isValidLatLng(courierPoint)) {
            [pickupRaw, dropoffRaw] = await Promise.all([
                this.calculateDistance(courierPoint, merchantPoint, options),
                this.calculateDistance(merchantPoint, customerPoint, options),
            ]);
            includesPickupLeg = true;
        } else {
            dropoffRaw = await this.calculateDistance(merchantPoint, customerPoint, options);
        }

        const flatPickup = options?.posPickupFlatFee ? this.posPickupFlatFee(vehicleType) : 0;
        const dropoffFee = this.calculateDeliveryFee(dropoffRaw, { vehicleType });
        const pickupFee = includesPickupLeg
            ? this.calculateDeliveryFee(pickupRaw, { vehicleType })
            : flatPickup;

        // Distance legs are already max-capped in computeDeliveryFee. Do not re-cap the
        // combined total — that made flat pickup (₦1000) + maxed dropoff (₦10000) display
        // as ₦10000 and silently drop the pickup leg.
        const fee = pickupFee + dropoffFee;

        const courierEarning = this.calculateCourierEarning(fee);

        return {
            pickupDistanceKm: round2(pickupRaw),
            dropoffDistanceKm: round2(dropoffRaw),
            totalDistanceKm: round2(pickupRaw + dropoffRaw),
            pickupFee,
            dropoffFee,
            fee,
            courierEarning,
            includesPickupLeg,
            usedPickupFlatFee: !includesPickupLeg && flatPickup > 0,
            pickupFlatFee: !includesPickupLeg ? flatPickup : 0,
        };
    }

    /**
     * One courier multi-store trip for POS carts spanning several merchants.
     * Order: closest store to the courier first, then remaining stores, then dropoff once.
     * Without courier GPS: visit farther-from-customer stores first and end at the closest
     * (short final dropoff). A dashboard POS quote passes posPickupFlatFee so the first stop
     * uses the flat pickup leg. Other quotes leave that leg at zero.
     * Fee = one pickup (flat or courier→first) + store→store hops + one last-store→customer dropoff.
     */
    async calculateMultiStoreTrip(
        courierPoint: LatLng | null,
        stores: MultiStoreStop[],
        customerPoint: LatLng,
        options?: { useCache?: boolean; vehicleType?: string | null; posPickupFlatFee?: boolean },
    ): Promise<MultiStorePricing> {
        await this.refreshPricing();
        if (!stores.length) {
            throw new Error('At least one store is required for a delivery quote');
        }
        if (!isValidLatLng(customerPoint)) {
            throw new Error('Customer location is required for a delivery quote');
        }

        const unique = new Map<string, MultiStoreStop>();
        for (const store of stores) {
            if (!store?.id || !isValidLatLng(store.point)) continue;
            unique.set(String(store.id), {
                id: String(store.id),
                name: String(store.name || 'Store'),
                point: store.point,
            });
        }
        const list = [...unique.values()];
        if (!list.length) {
            throw new Error('No stores with valid map coordinates');
        }

        const hasCourier = isValidLatLng(courierPoint);
        const orderedStores = list
            .map((store) => ({
                ...store,
                distance_to_customer_km: round2(haversineDistanceKm(store.point, customerPoint)),
                distance_to_courier_km: hasCourier
                    ? round2(haversineDistanceKm(courierPoint, store.point))
                    : null,
            }))
            .sort((a, b) => {
                if (hasCourier) {
                    return (a.distance_to_courier_km ?? 0) - (b.distance_to_courier_km ?? 0);
                }
                // No courier GPS: end at the store closest to the customer.
                return b.distance_to_customer_km - a.distance_to_customer_km;
            })
            .map((store, index) => ({ ...store, sequence: index + 1 }));

        const first = orderedStores[0];
        const last = orderedStores[orderedStores.length - 1];
        const flatPickup = options?.posPickupFlatFee ? this.posPickupFlatFee(options?.vehicleType) : 0;
        const legs: MultiStoreLeg[] = [];
        const feeOpts = { vehicleType: options?.vehicleType };

        let pickupRaw = 0;
        let includesPickupLeg = false;
        let pickupFee = flatPickup;
        if (isValidLatLng(courierPoint)) {
            pickupRaw = await this.calculateDistance(courierPoint, first.point, options);
            pickupFee = this.calculateDeliveryFee(pickupRaw, feeOpts);
            includesPickupLeg = true;
            legs.push({
                kind: 'pickup',
                from_label: 'Courier',
                to_label: first.name,
                to_merchant_id: first.id,
                distance_km: round2(pickupRaw),
                fee: pickupFee,
            });
        } else {
            legs.push({
                kind: 'pickup',
                from_label: 'Courier',
                to_label: first.name,
                to_merchant_id: first.id,
                distance_km: 0,
                fee: pickupFee,
            });
        }

        let interStoreDistanceKm = 0;
        let interStoreFee = 0;
        for (let i = 0; i < orderedStores.length - 1; i++) {
            const from = orderedStores[i];
            const to = orderedStores[i + 1];
            const dist = await this.calculateDistance(from.point, to.point, options);
            const legFee = this.calculateDeliveryFee(dist, feeOpts);
            interStoreDistanceKm += dist;
            interStoreFee += legFee;
            legs.push({
                kind: 'inter_store',
                from_label: from.name,
                to_label: to.name,
                from_merchant_id: from.id,
                to_merchant_id: to.id,
                distance_km: round2(dist),
                fee: legFee,
            });
        }

        const dropoffRaw = await this.calculateDistance(last.point, customerPoint, options);
        const dropoffFee = this.calculateDeliveryFee(dropoffRaw, feeOpts);
        legs.push({
            kind: 'dropoff',
            from_label: last.name,
            to_label: 'Customer',
            from_merchant_id: last.id,
            distance_km: round2(dropoffRaw),
            fee: dropoffFee,
        });

        const fee = pickupFee + interStoreFee + dropoffFee;
        const allocations = orderedStores.map((store) => ({ merchant_id: store.id, fee: 0 }));
        const byId = new Map(allocations.map((row) => [row.merchant_id, row]));
        // Pickup sticks to the first stop; each hop sticks to the destination store; dropoff to the last.
        const firstAlloc = byId.get(first.id);
        if (firstAlloc) firstAlloc.fee += pickupFee;
        for (const leg of legs) {
            if (leg.kind === 'inter_store' && leg.to_merchant_id) {
                const row = byId.get(leg.to_merchant_id);
                if (row) row.fee += leg.fee;
            }
        }
        const lastAlloc = byId.get(last.id);
        if (lastAlloc) lastAlloc.fee += dropoffFee;

        const totalDistanceKm = round2(pickupRaw + interStoreDistanceKm + dropoffRaw);
        const usedPickupFlatFee = !includesPickupLeg && flatPickup > 0;
        return {
            orderedStores,
            legs,
            pickupFee,
            interStoreFee,
            dropoffFee,
            fee,
            courierEarning: this.calculateCourierEarning(fee),
            pickupDistanceKm: round2(pickupRaw),
            interStoreDistanceKm: round2(interStoreDistanceKm),
            dropoffDistanceKm: round2(dropoffRaw),
            totalDistanceKm,
            includesPickupLeg,
            usedPickupFlatFee,
            pickupFlatFee: usedPickupFlatFee ? flatPickup : 0,
            etaMinutes: estimateCourierEtaMinutes({
                totalDistanceKm,
                storeCount: orderedStores.length,
                usedPickupFlatFee,
            }),
            allocations,
        };
    }

    /**
     * Ranks eligible online couriers near a merchant for smart dispatch and fee quoting.
     * Pre-filters by bounding box and GPS freshness on courier_locations so it scales cleanly
     * even with hundreds of online riders, excludes couriers at max capacity (3 active orders)
     * or who already rejected the order, and scores by distance + active load + GPS freshness + rating.
     */
    async rankEligibleCouriersForMerchant(
        merchantPoint: LatLng,
        options?: {
            excludeOrderId?: string;
            maxDistanceKm?: number;
            progressiveRadiiKm?: number[];
            rideType?: DeliveryRideType;
            staleMinutes?: number;
            limit?: number;
        },
    ): Promise<RankedCourierCandidate[]> {
        const targetRideType = options?.rideType;
        const defaultMaxKm = targetRideType === 'bicycle' ? MAX_BICYCLE_PICKUP_KM : MAX_NEAREST_COURIER_PICKUP_KM;
        const maxDistanceKm = Math.max(1, options?.maxDistanceKm ?? defaultMaxKm);
        const defaultRadii = targetRideType === 'bicycle' ? [2, 4, 7, 10] : [3, 7, 12, 22];
        const radii = (options?.progressiveRadiiKm && options.progressiveRadiiKm.length > 0
            ? options.progressiveRadiiKm
            : defaultRadii
        ).filter((r) => r <= maxDistanceKm);
        if (!radii.includes(maxDistanceKm)) radii.push(maxDistanceKm);
        const staleMinutes = Math.max(1, options?.staleMinutes ?? 15);
        const limit = Math.max(1, options?.limit ?? 10);

        const latDelta = maxDistanceKm / 111.32;
        const cosLat = Math.max(0.2, Math.cos((merchantPoint.lat * Math.PI) / 180));
        const lngDelta = maxDistanceKm / (111.32 * cosLat);

        const fetchLocationsWithin = async (minutes: number) => {
            const cutoff = new Date(Date.now() - minutes * 60 * 1000).toISOString();
            return supabase
                .from('courier_locations')
                .select('courier_id, lat, lng, updated_at')
                .gte('lat', merchantPoint.lat - latDelta)
                .lte('lat', merchantPoint.lat + latDelta)
                .gte('lng', merchantPoint.lng - lngDelta)
                .lte('lng', merchantPoint.lng + lngDelta)
                .gte('updated_at', cutoff)
                .order('updated_at', { ascending: false })
                .limit(500);
        };

        let { data: locationRows, error: locationsError } = await fetchLocationsWithin(staleMinutes);
        if (!locationsError && (!locationRows || locationRows.length === 0) && staleMinutes < 120) {
            // Graceful fallback to 2h window if no ultra-fresh GPS ping is present
            const fallback = await fetchLocationsWithin(120);
            locationRows = fallback.data;
            locationsError = fallback.error;
        }

        if (locationsError) {
            const msg = `${locationsError.message || ''}`.toLowerCase();
            if (
                locationsError.code === '42P01' ||
                locationsError.code === 'PGRST205' ||
                msg.includes('courier_locations')
            ) {
                console.warn('[LocationService] courier_locations table missing; skipping rider ranking.');
            } else {
                console.warn('[LocationService] Failed to query courier_locations:', locationsError.message);
            }
            return [];
        }

        if (!locationRows || locationRows.length === 0) return [];

        const locByCourierId = new Map<string, { location: LatLng; updatedAt: number }>();
        for (const row of locationRows) {
            const cid = (row as any).courier_id ? String((row as any).courier_id) : '';
            if (!cid || locByCourierId.has(cid)) continue;
            const loc = parseLatLng((row as any).lat, (row as any).lng);
            if (!loc) continue;
            const updatedAt = (row as any).updated_at ? new Date((row as any).updated_at).getTime() : Date.now();
            locByCourierId.set(cid, { location: loc, updatedAt });
        }

        const candidateIds = Array.from(locByCourierId.keys());
        if (candidateIds.length === 0) return [];

        const [couriersRes, activeOrdersRes, rejectionsRes] = await Promise.all([
            supabase
                .from('couriers')
                .select('id, user_id, name, vehicle_type, is_online, rating, status')
                .in('id', candidateIds)
                .eq('is_online', true)
                .eq('verification_status', 'verified'),
            supabase
                .from('orders')
                .select('courier_id')
                .in('courier_id', candidateIds)
                .in('status', ACTIVE_DISPATCH_STATUSES),
            options?.excludeOrderId
                ? supabase
                      .from('courier_order_rejections')
                      .select('courier_id')
                      .eq('order_id', options.excludeOrderId)
                      .in('courier_id', candidateIds)
                : Promise.resolve({ data: [], error: null }),
        ]);

        if (couriersRes.error || !couriersRes.data || couriersRes.data.length === 0) {
            return [];
        }

        const activeCountMap = new Map<string, number>();
        for (const row of activeOrdersRes.data || []) {
            const cid = (row as any).courier_id ? String((row as any).courier_id) : '';
            if (!cid) continue;
            activeCountMap.set(cid, (activeCountMap.get(cid) || 0) + 1);
        }

        const rejectedSet = new Set<string>(
            (rejectionsRes.data || []).map((r: any) => String(r.courier_id)),
        );

        const now = Date.now();
        const allEligible: RankedCourierCandidate[] = [];

        for (const courier of couriersRes.data as any[]) {
            const cid = String(courier.id);
            if (rejectedSet.has(cid)) continue;

            const activeCount = activeCountMap.get(cid) || 0;
            if (activeCount >= MAX_ACTIVE_ORDERS_FOR_RANKING) continue;

            const courierRideType: DeliveryRideType =
                String(courier.vehicle_type || 'bike').trim().toLowerCase() === 'bicycle'
                    ? 'bicycle'
                    : 'bike';
            if (targetRideType && courierRideType !== targetRideType) continue;

            const locEntry = locByCourierId.get(cid);
            if (!locEntry) continue;

            const straightLineKm = haversineDistanceKm(locEntry.location, merchantPoint);
            if (straightLineKm > maxDistanceKm) continue;

            const ageMinutes = Math.max(0, (now - locEntry.updatedAt) / 60000);
            const rating = Number(courier.rating) > 0 ? Number(courier.rating) : 4.5;

            // Uber-like composite score (lower is better):
            // proximity + active load penalty + GPS staleness penalty - rating bonus
            const score =
                straightLineKm +
                activeCount * 2.0 +
                Math.min(ageMinutes, 30) * 0.15 -
                Math.max(0, rating - 4.0) * 0.6;

            allEligible.push({
                courierId: cid,
                userId: courier.user_id ? String(courier.user_id) : null,
                name: courier.name || null,
                vehicleType: courier.vehicle_type || courierRideType,
                location: locEntry.location,
                straightLineKm: round2(straightLineKm),
                activeCount,
                rating,
                ageMinutes: round2(ageMinutes),
                score: round2(score),
            });
        }

        // Progressive expanding ring selection (3km -> 7km -> 15km -> 30km -> 50km)
        // Picks nearby riders first, and expands automatically if fewer than `limit` are close.
        for (const ringKm of radii) {
            const ringCandidates = allEligible.filter((c) => c.straightLineKm <= ringKm);
            if (ringCandidates.length >= limit || ringKm === radii[radii.length - 1]) {
                ringCandidates.sort((a, b) => a.score - b.score);
                return ringCandidates.slice(0, limit);
            }
        }

        allEligible.sort((a, b) => a.score - b.score);
        return allEligible.slice(0, limit);
    }

    /**
     * Finds the best eligible online courier near the merchant.
     */
    async findNearestOnlineCourierLocation(
        merchantPoint: LatLng,
        options?: { rideType?: DeliveryRideType },
    ): Promise<{ courierId: string; location: LatLng; straightLineKm: number } | null> {
        const ranked = await this.rankEligibleCouriersForMerchant(merchantPoint, {
            rideType: options?.rideType,
            limit: 1,
        });
        if (ranked.length === 0) return null;
        return {
            courierId: ranked[0].courierId,
            location: ranked[0].location,
            straightLineKm: ranked[0].straightLineKm,
        };
    }
}

export const locationService = new LocationService();
