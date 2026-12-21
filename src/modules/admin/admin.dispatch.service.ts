import { supabase } from '../../config/supabase';
import { MAX_ACTIVE_COURIER_ORDERS } from '../../common/constants/dispatch';
import { courierAssignmentBlockedMessage } from '../../common/utils/courierStatus';
import { SocketService } from '../notifications/socket.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OrderStatus } from '../../common/constants/orderStatus';
import { locationService, parseLatLng } from '../orders/location.service';
import { AuditActor, writeAuditLog } from './admin.audit';

const ORDER_SELECT = `
    *,
    merchant:merchants!orders_merchant_id_fkey(id, name, type, address, latitude, longitude),
    consumer:users!orders_consumer_id_fkey(id, first_name, last_name, phone),
    courier:couriers!orders_courier_id_fkey(id, name, vehicle_type, plate_number, is_online, location:courier_locations(lat, lng, updated_at))
`;

/**
 * Canonical DB enum `public.order_status` (see OrderStatus + migrations):
 * pending | accepted | preparing | ready_for_pickup | picked_up | on_the_way | delivered | cancelled
 *
 * UI buckets (not DB values):
 * - unassigned        → ready_for_pickup, no courier
 * - accepted          → courier assigned, not yet out (ready_for_pickup | accepted | preparing)
 * - out_for_delivery  → picked_up | on_the_way  (UI label only; DB has no "out_for_delivery")
 */

/** Waiting at merchant / assigned courier not yet en route. */
const ACCEPTED_BY_COURIER_STATUSES = [
    OrderStatus.READY_FOR_PICKUP,
    OrderStatus.ACCEPTED,
    OrderStatus.PREPARING,
] as const;

/** Courier has the parcel and is delivering (UI "Out for delivery"). */
const OUT_FOR_DELIVERY_STATUSES = [
    OrderStatus.PICKED_UP,
    OrderStatus.ON_THE_WAY,
] as const;

const ONGOING_STATUSES = [
    ...ACCEPTED_BY_COURIER_STATUSES,
    ...OUT_FOR_DELIVERY_STATUSES,
] as const;

const MAP_ACTIVE_STATUSES = [
    OrderStatus.PENDING,
    OrderStatus.ACCEPTED,
    OrderStatus.PREPARING,
    OrderStatus.READY_FOR_PICKUP,
    OrderStatus.PICKED_UP,
    OrderStatus.ON_THE_WAY,
    OrderStatus.DELIVERED,
] as const;

const PAIR_COLORS = [
    '#D32F2F',
    '#1976D2',
    '#388E3C',
    '#F57C00',
    '#7B1FA2',
    '#00838F',
    '#C2185B',
    '#5D4037',
];

type MerchantType = string | null | undefined;

const COMMERCIAL_MODULE_KEYS = new Set([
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
]);

/**
 * Map merchants.type → Feature 27 dispatch category key (module id).
 * Legacy grocery/restaurant/pharmacy/store remapped to canonical keys.
 */
function resolveModuleKey(merchantType: MerchantType): string {
    const type = String(merchantType || '').toLowerCase().trim();
    if (!type) return 'other';
    if (type.includes('parcel')) return 'parcel';
    if (type.includes('rental')) return 'other';

    if (COMMERCIAL_MODULE_KEYS.has(type)) return type;

    // Pre-migration compatibility.
    if (type === 'grocery' || type.includes('grocery')) return 'supermarket_groceries';
    if (type === 'restaurant' || type.includes('restaurant') || type.includes('food')) {
        return 'food_restaurant';
    }
    if (type === 'pharmacy' || type.includes('pharmacy')) return 'pharmacy_healthcare';
    if (type === 'store' || type.includes('shop')) return 'other';

    return 'other';
}

function emptyCategoryCounts() {
    return {
        unassigned: 0,
        accepted: 0,
        outForDelivery: 0,
        ongoing: 0,
    };
}

function orderStatusOf(row: any): string {
    return String(row?.status || row?.order_status || '').toLowerCase();
}

/** Map DB status → UI bucket used by DispatchMap filters / overview cards. */
function mapStatusBucket(status: string, hasCourier: boolean): string {
    if (status === OrderStatus.DELIVERED) return 'delivered';
    if (status === OrderStatus.CANCELLED) return 'cancelled';
    if ((OUT_FOR_DELIVERY_STATUSES as readonly string[]).includes(status)) {
        return 'out_for_delivery';
    }
    if (hasCourier && (ACCEPTED_BY_COURIER_STATUSES as readonly string[]).includes(status)) {
        return 'accepted';
    }
    if (
        !hasCourier &&
        (status === OrderStatus.READY_FOR_PICKUP ||
            status === OrderStatus.PENDING ||
            status === OrderStatus.ACCEPTED)
    ) {
        return 'unassigned';
    }
    if (status === OrderStatus.PENDING) return 'pending';
    return hasCourier ? 'accepted' : 'unassigned';
}

function shapeOrderRow(row: Record<string, unknown>) {
    const status = orderStatusOf(row);
    return {
        ...row,
        status,
        order_status: status,
        total_amount: row.total_amount ?? row.total_price,
    };
}

function finiteCoord(v: unknown): number | null {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

export class AdminDispatchService {
    async listAvailableOrders(page = 1, limit = 20) {
        const offset = (page - 1) * limit;

        const { data, error, count } = await supabase
            .from('orders')
            .select(ORDER_SELECT, { count: 'exact' })
            .eq('status', OrderStatus.READY_FOR_PICKUP)
            .is('courier_id', null)
            .order('created_at', { ascending: true })
            .range(offset, offset + limit - 1);

        if (error) {
            return { success: false, message: error.message, data: null };
        }

        return {
            success: true,
            data: (data || []).map((row) => shapeOrderRow(row as Record<string, unknown>)),
            pagination: {
                page,
                limit,
                total: count || 0,
                totalPages: Math.ceil((count || 0) / limit),
            },
        };
    }

    /**
     * Ongoing = courier assigned and still in progress
     * (accepted-by-courier + out-for-delivery statuses).
     */
    async listOngoingOrders(page = 1, limit = 20) {
        const offset = (page - 1) * limit;

        const { data, error, count } = await supabase
            .from('orders')
            .select(ORDER_SELECT, { count: 'exact' })
            .not('courier_id', 'is', null)
            .in('status', [...ONGOING_STATUSES])
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) {
            return { success: false, message: error.message, data: null };
        }

        return {
            success: true,
            data: (data || []).map((row) => shapeOrderRow(row as Record<string, unknown>)),
            pagination: { page, limit, total: count || 0, totalPages: Math.ceil((count || 0) / limit) },
        };
    }

    async getOverviewMap() {
        const [couriersRes, ordersRes] = await Promise.all([
            supabase
                .from('couriers')
                .select(`
                    id, name, vehicle_type, plate_number, is_online,
                    user:users!couriers_user_id_fkey(id, first_name, last_name, phone),
                    location:courier_locations(lat, lng, updated_at)
                `)
                .eq('is_online', true)
                .limit(200),
            supabase
                .from('orders')
                .select(ORDER_SELECT)
                .in('status', [...MAP_ACTIVE_STATUSES])
                .order('created_at', { ascending: false })
                .limit(200),
        ]);

        if (couriersRes.error) {
            return { success: false, message: couriersRes.error.message, data: null };
        }
        if (ordersRes.error) {
            return { success: false, message: ordersRes.error.message, data: null };
        }

        const colorByCourier = new Map<string, string>();
        let colorIdx = 0;
        const colorForCourier = (courierId: string | null) => {
            if (!courierId) return '#9E9E9E';
            if (!colorByCourier.has(courierId)) {
                colorByCourier.set(courierId, PAIR_COLORS[colorIdx % PAIR_COLORS.length]);
                colorIdx += 1;
            }
            return colorByCourier.get(courierId)!;
        };

        const latestLocation = (raw: unknown) => {
            if (!raw) return null;
            const list = Array.isArray(raw) ? raw : [raw];
            if (!list.length) return null;
            return [...list].sort((a: any, b: any) => {
                const ta = a?.updated_at ? new Date(a.updated_at).getTime() : 0;
                const tb = b?.updated_at ? new Date(b.updated_at).getTime() : 0;
                return tb - ta;
            })[0];
        };

        const deliveredCutoff = Date.now() - 2 * 60 * 60 * 1000;

        const couriers = (couriersRes.data || [])
            .map((row: any) => {
                const loc = latestLocation(row.location);
                const lat = finiteCoord(loc?.lat);
                const lng = finiteCoord(loc?.lng);
                if (lat == null || lng == null) return null;
                const color = colorForCourier(row.id);
                return {
                    id: row.id,
                    name:
                        row.name ||
                        `${row.user?.first_name || ''} ${row.user?.last_name || ''}`.trim() ||
                        'Courier',
                    lat,
                    lng,
                    vehicle_type: row.vehicle_type,
                    plate_number: row.plate_number,
                    is_online: row.is_online,
                    phone: row.user?.phone || null,
                    color,
                    last_location_at: loc?.updated_at || null,
                };
            })
            .filter(Boolean);

        const orders = (ordersRes.data || [])
            .map((row: any) => {
                const status = orderStatusOf(row);
                if (!(MAP_ACTIVE_STATUSES as readonly string[]).includes(status)) return null;

                // Keep delivered deliveries only for a short window so the map stays usable.
                if (status === OrderStatus.DELIVERED) {
                    const ts = row.updated_at || row.delivered_at || row.created_at;
                    const t = ts ? new Date(String(ts)).getTime() : 0;
                    if (!t || t < deliveredCutoff) return null;
                }

                const merchantLat = finiteCoord(row.merchant?.latitude);
                const merchantLng = finiteCoord(row.merchant?.longitude);
                const deliveryLat = finiteCoord(row.delivery_lat ?? row.dropoff_lat ?? row.latitude);
                const deliveryLng = finiteCoord(row.delivery_lng ?? row.dropoff_lng ?? row.longitude);
                if (
                    (merchantLat == null || merchantLng == null) &&
                    (deliveryLat == null || deliveryLng == null)
                ) {
                    return null;
                }

                const courierId = row.courier_id || row.courier?.id || null;
                const bucket = mapStatusBucket(status, Boolean(courierId));
                const color = colorForCourier(courierId);

                let courierLat: number | null = null;
                let courierLng: number | null = null;
                if (row.courier) {
                    const cloc = latestLocation(row.courier.location);
                    courierLat = finiteCoord(cloc?.lat);
                    courierLng = finiteCoord(cloc?.lng);
                }

                return {
                    id: row.id,
                    status,
                    status_bucket: bucket,
                    color,
                    courier_id: courierId,
                    courier_name: row.courier?.name || null,
                    merchant_id: row.merchant?.id || row.merchant_id || null,
                    merchant_name: row.merchant?.name || null,
                    merchant_lat: merchantLat,
                    merchant_lng: merchantLng,
                    delivery_lat: deliveryLat,
                    delivery_lng: deliveryLng,
                    delivery_address: row.delivery_address || null,
                    courier_lat: courierLat,
                    courier_lng: courierLng,
                    consumer_name:
                        `${row.consumer?.first_name || ''} ${row.consumer?.last_name || ''}`.trim() ||
                        null,
                };
            })
            .filter(Boolean);

        return {
            success: true,
            data: {
                couriers,
                orders,
                generated_at: new Date().toISOString(),
            },
        };
    }

    async getCounts() {
        // Feature 27: byCategory keyed by module id (e.g. food_restaurant, parcel).
        const byCategory: Record<string, ReturnType<typeof emptyCategoryCounts>> = {
            parcel: emptyCategoryCounts(),
        };
        for (const key of COMMERCIAL_MODULE_KEYS) {
            byCategory[key] = emptyCategoryCounts();
        }

        const bump = (
            categoryId: string,
            field: keyof ReturnType<typeof emptyCategoryCounts>,
            amount = 1,
        ) => {
            if (!byCategory[categoryId]) byCategory[categoryId] = emptyCategoryCounts();
            byCategory[categoryId][field] += amount;
        };

        const selectLite = 'id, status, merchant:merchants!orders_merchant_id_fkey(type)';

        const [u, a, o] = await Promise.all([
            supabase
                .from('orders')
                .select(selectLite)
                .eq('status', OrderStatus.READY_FOR_PICKUP)
                .is('courier_id', null),
            supabase
                .from('orders')
                .select(selectLite)
                .not('courier_id', 'is', null)
                .in('status', [...ACCEPTED_BY_COURIER_STATUSES]),
            supabase
                .from('orders')
                .select(selectLite)
                .not('courier_id', 'is', null)
                .in('status', [...OUT_FOR_DELIVERY_STATUSES]),
        ]);

        if (u.error || a.error || o.error) {
            return {
                success: false,
                message:
                    u.error?.message || a.error?.message || o.error?.message || 'Failed to load dispatch counts',
                data: null,
            };
        }

        for (const row of u.data || []) {
            const cat = resolveModuleKey((row as any).merchant?.type);
            bump(cat, 'unassigned');
        }

        for (const row of a.data || []) {
            const cat = resolveModuleKey((row as any).merchant?.type);
            bump(cat, 'accepted');
            bump(cat, 'ongoing');
        }

        for (const row of o.data || []) {
            const cat = resolveModuleKey((row as any).merchant?.type);
            bump(cat, 'outForDelivery');
            bump(cat, 'ongoing');
        }

        const totals = emptyCategoryCounts();
        for (const counts of Object.values(byCategory)) {
            totals.unassigned += counts.unassigned;
            totals.accepted += counts.accepted;
            totals.outForDelivery += counts.outForDelivery;
            totals.ongoing += counts.ongoing;
        }

        return {
            success: true,
            data: { byCategory, totals },
        };
    }

    async assignCourier(orderId: string, courierId: string) {
        const { data: courier, error: courierError } = await supabase
            .from('couriers')
            .select('id, user_id, name, is_online, vehicle_type, status')
            .eq('id', courierId)
            .single();

        if (courierError || !courier) {
            return { success: false, message: 'Courier not found' };
        }

        const blocked = courierAssignmentBlockedMessage(
            (courier as any).verification_status ?? (courier as any).status,
        );
        if (blocked) {
            return { success: false, message: blocked };
        }

        const { data: order, error: orderError } = await supabase
            .from('orders')
            .select(
                'id, status, courier_id, delivery_fee, delivery_lat, delivery_lng, merchant:merchants!orders_merchant_id_fkey(latitude, longitude), address:addresses(latitude, longitude)',
            )
            .eq('id', orderId)
            .single();

        if (orderError || !order) {
            return { success: false, message: 'Order not found' };
        }

        if (order.courier_id) {
            return { success: false, message: 'Order already has a courier assigned' };
        }

        if (order.status !== OrderStatus.READY_FOR_PICKUP) {
            return {
                success: false,
                message: `Order must be ready_for_pickup to assign (current: ${order.status})`,
            };
        }

        const { count: activeCount, error: countError } = await supabase
            .from('orders')
            .select('id', { count: 'exact', head: true })
            .eq('courier_id', courierId)
            .in('status', [...ONGOING_STATUSES]);

        if (countError) {
            return { success: false, message: countError.message };
        }
        if ((activeCount || 0) >= MAX_ACTIVE_COURIER_ORDERS) {
            return {
                success: false,
                message: `Courier already has the maximum of ${MAX_ACTIVE_COURIER_ORDERS} active orders`,
            };
        }

        let courierPoint = null;
        const { data: courierLoc, error: courierLocError } = await supabase
            .from('courier_locations')
            .select('lat, lng')
            .eq('courier_id', courierId)
            .maybeSingle();

        if (!courierLocError && courierLoc) {
            courierPoint = parseLatLng((courierLoc as any).lat, (courierLoc as any).lng);
        }

        const updatePayload: Record<string, unknown> = { courier_id: courierId };
        const merchantPoint = parseLatLng(
            (order as any)?.merchant?.latitude,
            (order as any)?.merchant?.longitude,
        );
        const customerPoint = parseLatLng(
            (order as any)?.delivery_lat ?? (order as any)?.address?.latitude,
            (order as any)?.delivery_lng ?? (order as any)?.address?.longitude,
        );

        let computedPricing: {
            courier_earning: number;
            pickup_distance_km: number;
            dropoff_distance_km: number;
            total_distance_km: number;
        } | null = null;

        if (merchantPoint && customerPoint) {
            const trip = await locationService.calculateTwoLegTrip(
                courierPoint,
                merchantPoint,
                customerPoint,
                { useCache: false, vehicleType: (courier as any).vehicle_type },
            );
            const effectiveFee = Math.max(trip.fee, Number((order as any).delivery_fee || 0));
            const courierEarning = locationService.calculateCourierEarning(effectiveFee);
            computedPricing = {
                courier_earning: courierEarning,
                pickup_distance_km: trip.pickupDistanceKm,
                dropoff_distance_km: trip.dropoffDistanceKm,
                total_distance_km: trip.totalDistanceKm,
            };
            Object.assign(updatePayload, computedPricing);
        }

        // Match courier.acceptOrder: assign courier only; keep status ready_for_pickup.
        let { data, error } = await supabase
            .from('orders')
            .update(updatePayload)
            .eq('id', orderId)
            .is('courier_id', null)
            .select()
            .single();

        if (
            error &&
            ((error as any).code === 'PGRST204' ||
                error.message?.includes('courier_earning') ||
                error.message?.includes('pickup_distance_km') ||
                error.message?.includes('dropoff_distance_km') ||
                error.message?.includes('total_distance_km'))
        ) {
            const fallbackRes = await supabase
                .from('orders')
                .update({ courier_id: courierId })
                .eq('id', orderId)
                .is('courier_id', null)
                .select()
                .single();
            data = fallbackRes.data;
            error = fallbackRes.error;
        }

        if (error) {
            return { success: false, message: error.message };
        }

        try {
            const socketService = SocketService.getInstance();
            socketService.emitToDrivers('delivery:assigned', {
                orderId,
                courierId: courier.user_id,
                message: 'You have been assigned a new delivery by admin',
            });
            const notificationsService = new NotificationsService();
            await notificationsService.sendPushNotificationToCourier(
                courierId,
                'New Delivery Assigned!',
                'You have been assigned a new delivery by admin.',
                { orderId, type: 'delivery:assigned' }
            );
        } catch {
            // Socket & push notification is best-effort
        }

        const shapedInput = computedPricing
            ? { ...(data as Record<string, unknown>), ...computedPricing }
            : (data as Record<string, unknown>);

        return {
            success: true,
            message: 'Courier assigned successfully',
            data: shapeOrderRow(shapedInput),
        };
    }

    private canUnassignCourier(status: string) {
        return (ACCEPTED_BY_COURIER_STATUSES as readonly string[]).includes(status);
    }

    async unassignCourier(orderId: string, audit?: { actor: AuditActor; reason: string }) {
        const { data: order, error } = await supabase
            .from('orders')
            .select('id, order_number, status, courier_id')
            .eq('id', orderId)
            .single();

        if (error || !order) {
            return { success: false, message: 'Order not found' };
        }
        if (!order.courier_id) {
            return { success: false, message: 'No courier is assigned to this order' };
        }
        if (!this.canUnassignCourier(String(order.status))) {
            return { success: false, message: 'Cannot unassign a courier after pickup has started' };
        }

        const previousCourierId = order.courier_id;
        const { data, error: updErr } = await supabase
            .from('orders')
            .update({ courier_id: null })
            .eq('id', orderId)
            .select()
            .single();

        if (updErr) {
            return { success: false, message: updErr.message };
        }

        if (audit?.actor && audit.reason) {
            await writeAuditLog({
                action: 'update',
                entityType: 'order',
                entityId: orderId,
                entityLabel: order.order_number || orderId,
                reason: audit.reason,
                before: { courier_id: previousCourierId },
                after: { courier_id: null },
                actor: audit.actor,
            }).catch(() => undefined);
        }

        return { success: true, message: 'Courier unassigned', data: shapeOrderRow(data as Record<string, unknown>) };
    }

    async reassignCourier(orderId: string, courierId: string, audit?: { actor: AuditActor; reason: string }) {
        const { data: order } = await supabase
            .from('orders')
            .select('id, courier_id, status')
            .eq('id', orderId)
            .maybeSingle();

        if (!order) {
            return { success: false, message: 'Order not found' };
        }

        if (order.courier_id) {
            if (!this.canUnassignCourier(String(order.status))) {
                return { success: false, message: 'Cannot reassign after pickup has started' };
            }
            const cleared = await this.unassignCourier(orderId, audit);
            if (!cleared.success) return cleared;
        }

        return this.assignCourier(orderId, courierId);
    }

    async getRecommendedCouriers(orderId: string, limit = 10) {
        const { data: order, error } = await supabase
            .from('orders')
            .select('id, merchant:merchants!orders_merchant_id_fkey(latitude, longitude)')
            .eq('id', orderId)
            .single();

        if (error || !order) {
            return { success: false, message: 'Order not found', data: [] };
        }

        const merchantPoint = parseLatLng(
            (order as any)?.merchant?.latitude,
            (order as any)?.merchant?.longitude,
        );
        if (!merchantPoint) {
            return { success: false, message: 'Merchant coordinates unavailable', data: [] };
        }

        const candidates = await locationService.rankEligibleCouriersForMerchant(merchantPoint, {
            excludeOrderId: orderId,
            limit,
        });

        return { success: true, data: candidates };
    }
}
