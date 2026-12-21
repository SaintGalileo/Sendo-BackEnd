import axios from 'axios';
import { supabase } from '../../config/supabase';
import { OrderStatus } from '../../common/constants/orderStatus';
import { SocketService } from '../notifications/socket.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MerchantEarningsService } from '../merchant/earnings.service';
import { UtilityService } from '../utility/utility.service';
import { EmailService } from '../notifications/email.service';
import {
    locationService,
    LatLng,
    MAX_BICYCLE_PICKUP_KM,
    MAX_NEAREST_COURIER_PICKUP_KM,
    normalizeRideType,
    parseLatLng,
} from '../orders/location.service';
import { orderSettlementService } from '../orders/settlement.service';
import { haversineDistanceKm } from '../../common/utils/geo.util';
import { assertCanRequestWithdrawal, sumPendingWithdrawals, spendableBalance } from '../../common/utils/withdrawalHold';
import { listWithdrawalSlotRows, pendingDebitAdjustmentTotal } from '../payments/withdrawalHolds';
import { LAGOS_TIMEZONE } from '../../common/utils/lagosTime';

type DeliveryBucket = 'ongoing' | 'completed' | 'cancelled';
type CourierDeliveryOrder = Record<string, any>;
type CourierDeliveriesGrouped = {
    ongoing: CourierDeliveryOrder[];
    completed: CourierDeliveryOrder[];
    cancelled: CourierDeliveryOrder[];
};
type CachedOrderPricing = {
    courierEarning: number;
    pickupDistanceKm: number;
    dropoffDistanceKm: number;
    totalDistanceKm: number;
};

import { MAX_ACTIVE_COURIER_ORDERS } from '../../common/constants/dispatch';
import { courierAssignmentBlockedMessage } from '../../common/utils/courierStatus';
import { bankChangeService } from '../admin/bankChange.service';
export { MAX_ACTIVE_COURIER_ORDERS };

const acceptedOrderPayoutCache = new Map<string, CachedOrderPricing>();

export class CourierService {
    private readonly socketService = SocketService.getInstance();
    private readonly notificationsService = new NotificationsService();
    private readonly merchantEarningsService = new MerchantEarningsService();
    private readonly utilityService = new UtilityService();
    private readonly emailService = new EmailService();
    private readonly courierOrderSelect =
        '*, merchant:merchants(*), address:addresses(*), consumer:users!consumer_id(id, first_name, last_name, phone, email), items:order_items(*, product:products(*)), courier:couriers(*, user:users(*))';
    
    private readonly deliveryStatusMap = {
        ongoing: [
            OrderStatus.PICKED_UP,
            OrderStatus.ON_THE_WAY,
            OrderStatus.READY_FOR_PICKUP,
            OrderStatus.ACCEPTED,
            OrderStatus.PREPARING,
        ],
        completed: [OrderStatus.DELIVERED],
        cancelled: [OrderStatus.CANCELLED]
    } as const;

    private async getActiveOrderCount(courierId: string): Promise<number> {
        const { count, error } = await supabase
            .from('orders')
            .select('id', { count: 'exact', head: true })
            .eq('courier_id', courierId)
            .in('status', [...this.deliveryStatusMap.ongoing]);

        if (error) throw new Error(error.message);
        return count || 0;
    }

    private isCourierLocationsTableMissing(error: any): boolean {
        if (!error) return false;
        const message = `${error.message || ''}`.toLowerCase();
        return error.code === '42P01' || error.code === 'PGRST205' || message.includes('courier_locations');
    }

    private isPricingColumnMissing(error: any): boolean {
        if (!error) return false;
        const message = `${error.message || ''}`.toLowerCase();
        return (
            error.code === 'PGRST204' ||
            message.includes('courier_earning') ||
            message.includes('pickup_distance_km') ||
            message.includes('dropoff_distance_km') ||
            message.includes('total_distance_km')
        );
    }

    private async getCourierLocation(
        courierId: string,
        overrideCoords?: { lat?: unknown; lng?: unknown },
    ): Promise<LatLng | null> {
        const override = parseLatLng(overrideCoords?.lat, overrideCoords?.lng);
        if (override) return override;

        const { data, error } = await supabase
            .from('courier_locations')
            .select('lat, lng')
            .eq('courier_id', courierId)
            .maybeSingle();

        if (error) {
            if (!this.isCourierLocationsTableMissing(error)) {
                console.warn('[CourierService] Failed to read courier location:', error.message);
            }
            return null;
        }

        return parseLatLng((data as any)?.lat, (data as any)?.lng);
    }

    private extractOrderPoints(order: any): { merchantPoint: LatLng | null; customerPoint: LatLng | null } {
        const merchantPoint = parseLatLng(order?.merchant?.latitude, order?.merchant?.longitude);
        const customerPoint = parseLatLng(
            order?.delivery_lat ?? order?.address?.latitude,
            order?.delivery_lng ?? order?.address?.longitude,
        );
        return { merchantPoint, customerPoint };
    }

    private async computeCourierPricingForOrder(
        courierPoint: LatLng | null,
        order: any,
        options?: { useCache?: boolean },
    ): Promise<CachedOrderPricing & { effectiveFee: number }> {
        const existingDeliveryFee = Number(order?.delivery_fee || 0);
        const { merchantPoint, customerPoint } = this.extractOrderPoints(order);

        if (merchantPoint && customerPoint) {
            const rideType = normalizeRideType(order?.ride_type);
            const trip = await locationService.calculateTwoLegTrip(
                courierPoint,
                merchantPoint,
                customerPoint,
                { ...options, rideType },
            );
            // Always base courier payout on the delivery fee actually charged to the customer when present
            const effectiveFee = existingDeliveryFee > 0 ? existingDeliveryFee : trip.fee;
            const courierEarning = locationService.calculateCourierEarning(effectiveFee);
            return {
                courierEarning,
                effectiveFee,
                pickupDistanceKm: trip.pickupDistanceKm,
                dropoffDistanceKm: trip.dropoffDistanceKm,
                totalDistanceKm: trip.totalDistanceKm,
            };
        }

        return {
            courierEarning: locationService.calculateCourierEarning(existingDeliveryFee),
            effectiveFee: existingDeliveryFee,
            pickupDistanceKm: 0,
            dropoffDistanceKm: 0,
            totalDistanceKm: 0,
        };
    }

    private attachPricingFields(order: any, pricing: CachedOrderPricing) {
        return {
            ...order,
            courier_earning: pricing.courierEarning,
            pickup_distance_km: pricing.pickupDistanceKm,
            dropoff_distance_km: pricing.dropoffDistanceKm,
            total_distance_km: pricing.totalDistanceKm,
        };
    }

    private enrichStoredOrderPricing(order: any): any {
        if (!order) return order;
        const dbEarning = Number(order.courier_earning || 0);
        const cached = order.id ? acceptedOrderPayoutCache.get(String(order.id)) : undefined;

        if (dbEarning > 0) {
            return order;
        }

        if (cached) {
            return {
                ...order,
                courier_earning: cached.courierEarning,
                pickup_distance_km: order.pickup_distance_km ?? cached.pickupDistanceKm,
                dropoff_distance_km: order.dropoff_distance_km ?? cached.dropoffDistanceKm,
                total_distance_km: order.total_distance_km ?? cached.totalDistanceKm,
            };
        }

        return {
            ...order,
            courier_earning: locationService.calculateCourierEarning(Number(order.delivery_fee || 0)),
        };
    }

    // --- Profile ---
    async getProfile(userId: string) {
        const { data, error } = await supabase
            .from('couriers')
            .select('*')
            .eq('user_id', userId)
            .single();

        if (error && error.code !== 'PGRST116') throw new Error(error.message);

        // If not found, create a basic profile record or return null
        if (!data) {
            const { data: newData, error: createError } = await supabase
                .from('couriers')
                .insert([{ user_id: userId, is_online: false }])
                .select()
                .single();

            if (createError) throw new Error(createError.message);
            return { ...newData, rating: 0, review_count: 0 };
        }

        const { data: reviewRows, error: reviewErr } = await supabase
            .from('reviews')
            .select('rating')
            .eq('courier_id', data.id);

        if (reviewErr || !Array.isArray(reviewRows) || reviewRows.length === 0) {
            return { ...data, rating: Number(data.rating || 0), review_count: 0 };
        }

        const validRatings = reviewRows
            .map((r: any) => Number(r.rating))
            .filter((n: number) => Number.isFinite(n) && n > 0);
        const avg =
            validRatings.length > 0
                ? Number((validRatings.reduce((a: number, b: number) => a + b, 0) / validRatings.length).toFixed(1))
                : 0;

        return {
            ...data,
            rating: avg,
            review_count: validRatings.length,
        };
    }

    /** The courier row plus the account details that live on `users`, flattened for the app. */
    async getProfileWithUser(userId: string) {
        const profile = await this.getProfile(userId);
        const { data } = await supabase
            .from('couriers')
            .select('*, user:users!couriers_user_id_fkey(first_name, last_name, phone, email, avatar_url)')
            .eq('id', profile.id)
            .maybeSingle();

        const row: any = data ?? profile;
        const user = row.user ?? null;
        return {
            ...row,
            first_name: user?.first_name ?? null,
            last_name: user?.last_name ?? null,
            phone: user?.phone ?? null,
            email: user?.email ?? null,
            avatar_url: row.avatar_url ?? user?.avatar_url ?? null,
        };
    }

    async updateProfile(userId: string, rawUpdate: any) {
        const profile = await this.getProfile(userId);
        // The profile response carries joined account fields. They are not courier columns, so drop them
        // if an app sends the whole object back, along with identifiers that must never change.
        const updateData = { ...(rawUpdate || {}) };
        for (const key of ['user', 'first_name', 'last_name', 'phone', 'email', 'id', 'user_id', 'created_at']) {
            delete updateData[key];
        }
        const { data, error } = await supabase
            .from('couriers')
            .update(updateData)
            .eq('id', profile.id)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    async updatePushId(userId: string, pushId: string) {
        const profile = await this.getProfile(userId);
        const { data, error } = await supabase
            .from('couriers')
            .update({ push_id: pushId })
            .eq('id', profile.id)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return data;
    }

    // --- Availability ---
    async setOnlineStatus(
        userId: string,
        isOnline: boolean,
        options?: {
            lat?: number;
            lng?: number;
            heading?: number;
            speed?: number;
            accuracy?: number;
            batteryLevel?: number;
            deviceId?: string;
            source?: string;
        }
    ) {
        const profile = await this.getProfile(userId);
        const { data, error } = await supabase
            .from('couriers')
            .update({ is_online: isOnline })
            .eq('id', profile.id)
            .select()
            .single();

        if (error) throw new Error(error.message);

        if (isOnline && options?.lat !== undefined && options?.lng !== undefined) {
            const { error: locationError } = await supabase
                .from('courier_locations')
                .upsert({
                    courier_id: profile.id,
                    lat: options.lat,
                    lng: options.lng,
                    updated_at: new Date().toISOString()
                }, { onConflict: 'courier_id' });

            if (locationError) {
                if (!this.isCourierLocationsTableMissing(locationError)) {
                    throw new Error(locationError.message);
                }

                console.warn('[CourierService] courier_locations table missing; online status updated without location write.');
            }
        }

        return {
            ...data,
            isOnline: Boolean(data?.is_online),
            is_online: Boolean(data?.is_online),
            liveContext: options
                ? {
                    lat: options.lat,
                    lng: options.lng,
                    heading: options.heading,
                    speed: options.speed,
                    accuracy: options.accuracy,
                    batteryLevel: options.batteryLevel,
                    deviceId: options.deviceId,
                    source: options.source
                }
                : null
        };
    }

    async getStatus(userId: string) {
        const profile = await this.getProfile(userId);
        return { isOnline: profile.is_online };
    }

    // --- Jobs / Orders ---
    async getAvailableOrders(userId: string, coords?: { lat?: unknown; lng?: unknown }) {
        const profile = await this.getProfile(userId);
        if (!profile.is_online) {
            return [];
        }
        const activeCount = await this.getActiveOrderCount(profile.id);
        if (activeCount >= MAX_ACTIVE_COURIER_ORDERS) {
            return [];
        }

        const courierPoint = await this.getCourierLocation(profile.id, coords);

        // Fetch orders this courier already rejected so we don't keep showing them
        let rejectedOrderIds = new Set<string>();
        const { data: rejections } = await supabase
            .from('courier_order_rejections')
            .select('order_id')
            .eq('courier_id', profile.id);
        if (Array.isArray(rejections)) {
            rejectedOrderIds = new Set(rejections.map((r: any) => String(r.order_id)));
        }

        // Needs a PostGIS nearest neighbor query in real app.
        // For now, only expose orders that are actually ready for pickup.
        const { data, error } = await supabase
            .from('orders')
            .select(this.courierOrderSelect)
            .eq('status', OrderStatus.READY_FOR_PICKUP)
            .is('courier_id', null);

        if (error) throw new Error(error.message);

        const courierVehicle = String(profile.vehicle_type || '')
            .trim()
            .toLowerCase();
        const normalizedCourierRide =
            courierVehicle === 'bicycle' ? 'bicycle' : courierVehicle === 'bike' ? 'bike' : null;
        const maxPickupKm =
            normalizedCourierRide === 'bicycle' ? MAX_BICYCLE_PICKUP_KM : MAX_NEAREST_COURIER_PICKUP_KM;

        const visible = (data || []).filter((o: any) => {
            if (rejectedOrderIds.has(String(o.id))) return false;
            const orderRide = String(o.ride_type || '')
                .trim()
                .toLowerCase();
            if (
                normalizedCourierRide &&
                (orderRide === 'bike' || orderRide === 'bicycle') &&
                orderRide !== normalizedCourierRide
            ) {
                return false;
            }

            // Hard intra-city distance guardrail (e.g. prevent Uyo riders seeing Calabar orders)
            const merchantPoint = parseLatLng(o?.merchant?.latitude, o?.merchant?.longitude);
            if (courierPoint && merchantPoint) {
                const straightKm = haversineDistanceKm(courierPoint, merchantPoint);
                if (straightKm > maxPickupKm) {
                    return false;
                }
            } else if (profile?.city && o?.merchant?.city) {
                const cCity = String(profile.city).trim().toLowerCase();
                const mCity = String(o.merchant.city).trim().toLowerCase();
                if (cCity && mCity && cCity !== mCity) {
                    return false;
                }
            }

            return true;
        });

        const enriched = await Promise.all(
            visible.map(async (order: any) => {
                const pricing = await this.computeCourierPricingForOrder(courierPoint, order, {
                    useCache: true,
                });
                return this.attachPricingFields(order, pricing);
            }),
        );

        return enriched
            .sort(
                (a: any, b: any) =>
                    Number(a.pickup_distance_km ?? 9999) - Number(b.pickup_distance_km ?? 9999),
            )
            .slice(0, 20);
    }

    async getOrderByIdForCourier(userId: string, orderId: string, coords?: { lat?: unknown; lng?: unknown }) {
        const profile = await this.getProfile(userId);
        const { data, error } = await supabase
            .from('orders')
            .select(this.courierOrderSelect)
            .eq('id', orderId)
            .or(`courier_id.eq.${profile.id},courier_id.is.null`)
            .single();

        if (error) throw new Error(error.message);

        if (!data?.courier_id) {
            const courierPoint = await this.getCourierLocation(profile.id, coords);
            const pricing = await this.computeCourierPricingForOrder(courierPoint, data, {
                useCache: true,
            });
            return this.attachPricingFields(data, pricing);
        }

        return this.enrichStoredOrderPricing(data);
    }

    async getDeliveries(userId: string, bucket: DeliveryBucket): Promise<CourierDeliveryOrder[]>;
    async getDeliveries(userId: string): Promise<CourierDeliveriesGrouped>;
    async getDeliveries(userId: string, bucket?: DeliveryBucket): Promise<CourierDeliveryOrder[] | CourierDeliveriesGrouped> {
        const profile = await this.getProfile(userId);

        if (bucket) {
            const statuses = this.deliveryStatusMap[bucket];
            const { data, error } = await supabase
                .from('orders')
                .select('*, merchant:merchants(*), address:addresses(*), items:order_items(*, product:products(*))')
                .eq('courier_id', profile.id)
                .in('status', [...statuses])
                .order('created_at', { ascending: false });

            if (error) throw new Error(error.message);
            return (data || []).map((order) => this.enrichStoredOrderPricing(order));
        }

        const [ongoing, completed, cancelled]: [CourierDeliveryOrder[], CourierDeliveryOrder[], CourierDeliveryOrder[]] = await Promise.all([
            this.getDeliveries(userId, 'ongoing'),
            this.getDeliveries(userId, 'completed'),
            this.getDeliveries(userId, 'cancelled')
        ]);

        return {
            ongoing,
            completed,
            cancelled
        };
    }

    async acceptOrder(userId: string, orderId: string, coords?: { lat?: unknown; lng?: unknown }) {
        const profile = await this.getProfile(userId);
        const blocked = courierAssignmentBlockedMessage(
            (profile as any).verification_status ?? (profile as any).status,
        );
        if (blocked) throw new Error(blocked);
        const activeCount = await this.getActiveOrderCount(profile.id);
        if (activeCount >= MAX_ACTIVE_COURIER_ORDERS) {
            throw new Error(
                `You can only accept up to ${MAX_ACTIVE_COURIER_ORDERS} active orders at a time. Complete an ongoing delivery first.`,
            );
        }

        const { data: order, error: orderError } = await supabase
            .from('orders')
            .select('*, merchant:merchants(*), address:addresses(*)')
            .eq('id', orderId)
            .single();

        if (orderError) {
            if (orderError.code === 'PGRST116') {
                throw new Error('Order not found');
            }
            throw new Error(orderError.message || 'Order not found');
        }
        if (!order) throw new Error('Order not found');
        if (order.courier_id) throw new Error('Order already assigned');
        if (order.status !== OrderStatus.READY_FOR_PICKUP) {
            throw new Error('Order is not ready for pickup yet');
        }

        const courierVehicle = String(profile.vehicle_type || '')
            .trim()
            .toLowerCase();
        const normalizedCourierRide =
            courierVehicle === 'bicycle' ? 'bicycle' : courierVehicle === 'bike' ? 'bike' : null;
        const orderRide = String((order as any).ride_type || '')
            .trim()
            .toLowerCase();
        if (
            normalizedCourierRide &&
            (orderRide === 'bike' || orderRide === 'bicycle') &&
            orderRide !== normalizedCourierRide
        ) {
            throw new Error(`This order requires a ${orderRide} rider.`);
        }

        const overrideCoords = parseLatLng(coords?.lat, coords?.lng);
        if (overrideCoords) {
            const { error: locErr } = await supabase
                .from('courier_locations')
                .upsert(
                    {
                        courier_id: profile.id,
                        lat: overrideCoords.lat,
                        lng: overrideCoords.lng,
                        updated_at: new Date().toISOString(),
                    },
                    { onConflict: 'courier_id' },
                );
            if (locErr && !this.isCourierLocationsTableMissing(locErr)) {
                console.warn('[CourierService] Failed to persist courier coordinates on accept:', locErr.message);
            }
        }

        const courierPoint = overrideCoords ?? (await this.getCourierLocation(profile.id));
        const merchantPoint = parseLatLng(
            (order as any)?.merchant?.latitude,
            (order as any)?.merchant?.longitude,
        );
        const maxPickupKm =
            normalizedCourierRide === 'bicycle' ? MAX_BICYCLE_PICKUP_KM : MAX_NEAREST_COURIER_PICKUP_KM;
        if (courierPoint && merchantPoint) {
            const pickupKm = haversineDistanceKm(courierPoint, merchantPoint);
            if (pickupKm > maxPickupKm) {
                throw new Error(
                    `This order is outside your pickup radius (${pickupKm.toFixed(1)} km away, max ${maxPickupKm} km).`,
                );
            }
        }
        const pricing = await this.computeCourierPricingForOrder(courierPoint, order, { useCache: false });
        acceptedOrderPayoutCache.set(orderId, pricing);

        const updatePayload: any = {
            courier_id: profile.id,
            courier_earning: pricing.courierEarning,
            pickup_distance_km: pricing.pickupDistanceKm,
            dropoff_distance_km: pricing.dropoffDistanceKm,
            total_distance_km: pricing.totalDistanceKm,
        };
        if (!(order as any).driver_pickup_code) {
            updatePayload.driver_pickup_code = Math.floor(1000 + Math.random() * 9000).toString();
        }

        let { data: assignedOrder, error } = await supabase
            .from('orders')
            .update(updatePayload) // Just assign courier, lock two-leg pricing, and claim code
            .eq('id', orderId)
            .is('courier_id', null)
            .select()
            .single();

        if (error && (error.message?.includes('driver_pickup_code') || this.isPricingColumnMissing(error))) {
            const retryPayload: any = { ...updatePayload };
            if (error.message?.includes('driver_pickup_code')) {
                delete retryPayload.driver_pickup_code;
            }
            if (this.isPricingColumnMissing(error)) {
                delete retryPayload.courier_earning;
                delete retryPayload.pickup_distance_km;
                delete retryPayload.dropoff_distance_km;
                delete retryPayload.total_distance_km;
            }
            const fallback = await supabase
                .from('orders')
                .update(retryPayload)
                .eq('id', orderId)
                .is('courier_id', null)
                .select()
                .single();
            assignedOrder = fallback.data;
            error = fallback.error;

            if (error && (error.message?.includes('driver_pickup_code') || this.isPricingColumnMissing(error))) {
                const minimalFallback = await supabase
                    .from('orders')
                    .update({ courier_id: profile.id })
                    .eq('id', orderId)
                    .is('courier_id', null)
                    .select()
                    .single();
                assignedOrder = minimalFallback.data;
                error = minimalFallback.error;
            }
        }

        if (error) {
            if (error.code === 'PGRST116') {
                throw new Error('Order already assigned');
            }
            throw new Error(error.message);
        }
        const fetched = await this.getOrderByIdForCourier(userId, orderId, coords);
        const data = this.attachPricingFields(fetched, pricing);

        // Notify User and Merchant
        this.socketService.emitToUser(data.consumer_id, 'order_status_changed', data);
        this.socketService.emitToMerchant(data.merchant_id, 'courier_assigned', data);
        this.socketService.emitToAvailableDrivers('available_order_taken', {
            orderId: data.id,
            courierId: profile.id
        });

        // Notify User via Push
        try {
            await this.notificationsService.sendPushNotification(
                data.consumer_id,
                'Courier Assigned!',
                `A courier has been assigned to your order and is heading to the merchant.`,
                { orderId, type: 'courier_assigned' }
            );
        } catch (pushError: any) {
            console.error('[CourierService] Failed to send push notification:', pushError.message);
        }

        return data || assignedOrder;
    }

    async rejectOrder(userId: string, orderId: string) {
        // For a food app, reject just means this courier didn't accept it.
        // We typically handle this by tracking rejections in a `courier_order_rejections` table 
        // to prevent showing it again to this courier. 
        const profile = await this.getProfile(userId);

        const { error } = await supabase
            .from('courier_order_rejections')
            .insert([{ courier_id: profile.id, order_id: orderId }]);

        if (error) throw new Error(error.message);
        return true;
    }

    // --- Delivery Process ---
    async updateOrderDeliveryStatus(
        userId: string,
        orderId: string,
        status: string,
        verificationCode?: string,
        proofOptions?: { proofPhotoUrl?: string; lat?: number; lng?: number },
    ) {
        const profile = await this.getProfile(userId);
        const { data: existingOrder, error: existingOrderError } = await supabase
            .from('orders')
            .select('status, delivery_code, driver_pickup_code, delivery_lat, delivery_lng')
            .eq('id', orderId)
            .eq('courier_id', profile.id)
            .single();

        if (existingOrderError) throw new Error(existingOrderError.message);

        const proofPhotoUrl = proofOptions?.proofPhotoUrl ? String(proofOptions.proofPhotoUrl).trim() : '';
        let deliveryProofMethod: string | null = null;

        // Verify customer delivery code (or DoorDash-style photo+GPS fallback) before completing delivery
        if (status === OrderStatus.DELIVERED && (existingOrder as any).delivery_code) {
            const expectedCode = String((existingOrder as any).delivery_code).trim();
            const providedCode = verificationCode != null ? String(verificationCode).trim() : '';

            if (providedCode && providedCode === expectedCode) {
                deliveryProofMethod = 'pin';
            } else if (proofPhotoUrl) {
                const courierPos = parseLatLng(proofOptions?.lat, proofOptions?.lng);
                const dropoffPos = parseLatLng(
                    (existingOrder as any).delivery_lat,
                    (existingOrder as any).delivery_lng,
                );
                if (courierPos && dropoffPos) {
                    const distanceKm = haversineDistanceKm(courierPos, dropoffPos);
                    if (distanceKm > 0.5) {
                        throw new Error(
                            'You appear too far from the delivery address to complete without the customer PIN.',
                        );
                    }
                }
                deliveryProofMethod = 'photo_gps';
            } else {
                throw new Error(
                    'Invalid delivery verification code. Ask the customer for their 4-digit code or upload a drop-off photo.',
                );
            }
        }

        // Verify driver pickup code if courier submits code at pickup
        if (status === OrderStatus.PICKED_UP && verificationCode && (existingOrder as any).driver_pickup_code) {
            const expectedCode = String((existingOrder as any).driver_pickup_code).trim();
            const providedCode = String(verificationCode).trim();
            if (providedCode !== expectedCode) {
                throw new Error('Invalid rider claim code.');
            }
        }

        const updateFields: Record<string, unknown> = { status };
        if (proofPhotoUrl && status === OrderStatus.DELIVERED) {
            updateFields.courier_delivery_image = proofPhotoUrl;
        }
        if (deliveryProofMethod && status === OrderStatus.DELIVERED) {
            updateFields.delivery_proof_method = deliveryProofMethod;
        }

        let { error } = await supabase
            .from('orders')
            .update(updateFields)
            .eq('id', orderId)
            .eq('courier_id', profile.id)
            .select()
            .single();

        if (
            error &&
            ((error as any).code === 'PGRST204' ||
                error.message?.includes('delivery_proof_method') ||
                error.message?.includes('courier_delivery_image'))
        ) {
            const fallbackUpdate: Record<string, unknown> = { status };
            if (proofPhotoUrl && !error.message?.includes('courier_delivery_image')) {
                fallbackUpdate.courier_delivery_image = proofPhotoUrl;
            }
            const retryRes = await supabase
                .from('orders')
                .update(fallbackUpdate)
                .eq('id', orderId)
                .eq('courier_id', profile.id)
                .select()
                .single();
            error = retryRes.error;
        }

        if (error) throw new Error(error.message);

        if (proofPhotoUrl && status === OrderStatus.DELIVERED) {
            try {
                await supabase.from('order_evidence').insert({
                    order_id: orderId,
                    actor_type: 'courier',
                    actor_id: profile.id,
                    stage: 'courier_delivery',
                    image_url: proofPhotoUrl,
                    metadata: {
                        method: deliveryProofMethod || 'photo_gps',
                        lat: proofOptions?.lat ?? null,
                        lng: proofOptions?.lng ?? null,
                    },
                });
            } catch {
                // Best-effort evidence log
            }
        }

        const data = await this.getOrderByIdForCourier(userId, orderId);

        // Notify User and Merchant
        this.socketService.emitToUser(data.consumer_id, 'order_status_changed', data);
        this.socketService.emitToMerchant(data.merchant_id, 'order_status_changed', data);

        // Notify User via Push
        let title = 'Order Update';
        let body = `Your order status has changed to ${status.replace('_', ' ')}`;

        switch (status) {
            case OrderStatus.PICKED_UP:
                title = 'Order Picked Up!';
                body = 'The courier has picked up your order and is on the way.';
                break;
            case OrderStatus.ON_THE_WAY:
                title = 'Order on the Way!';
                body = 'Your courier is nearby!';
                break;
            case OrderStatus.DELIVERED:
                title = 'Order Delivered!';
                body = 'Enjoy your meal!';
                break;
        }

        try {
            await this.notificationsService.sendPushNotification(
                data.consumer_id,
                title,
                body,
                { orderId, status, type: 'order_status_update' }
            );
        } catch (pushError: any) {
            console.error('[CourierService] Failed to send push notification:', pushError.message);
        }

        const cachedPricing = acceptedOrderPayoutCache.get(orderId);
        const courierPayout =
            Number(data.courier_earning) > 0
                ? Number(data.courier_earning)
                : cachedPricing?.courierEarning ??
                  locationService.calculateCourierEarning(Number(data.delivery_fee || 0));

        // Stage 1 (DoorDash-style): Credit merchant upon verified courier pickup so store isn't blocked by drop-off issues
        if (status === OrderStatus.PICKED_UP && existingOrder?.status !== OrderStatus.PICKED_UP) {
            orderSettlementService
                .settleMerchantForOrder(orderId, 'pickup', data)
                .catch((err: any) =>
                    console.error('[CourierService] Failed pickup merchant settlement:', err?.message),
                );
        }

        // Stage 2: Settle both courier and merchant (idempotent) upon delivery completion
        if (status === OrderStatus.DELIVERED && existingOrder?.status !== OrderStatus.DELIVERED) {
            const settlement = await orderSettlementService.settleOrder(orderId, {
                stage: 'delivery',
                order: { ...data, courier_earning: courierPayout },
            });
            acceptedOrderPayoutCache.delete(orderId);

            // Send completion thank-you emails to customer and merchant
            this.emailService.sendOrderDeliveredEmails(orderId, data, settlement.merchant.amount).catch(err => {
                console.error('[CourierService] Failed to send delivered emails:', err.message);
            });
        }

        return {
            ...data,
            courier_earning: courierPayout,
        };
    }

    // --- Earnings & Payouts ---
    async getEarnings(userId: string) {
        const profile = await this.getProfile(userId);

        const { data, error } = await supabase
            .from('courier_earnings')
            .select('*')
            .eq('courier_id', profile.id);

        if (error) throw new Error(error.message);

        const totalEarned = (data || []).reduce((sum, earn) => sum + Number(earn.amount || 0), 0);
        const netEarnings = Number(totalEarned.toFixed(2));
        // courier_earnings rows are already the courier's share after Sendo's delivery cut
        // (courier_commission_percent), so no second platform charge comes off the balance.
        const platformChargeRate = 0;
        const platformCharge = 0;
        const grossProfit = netEarnings;

        const lagosNow = new Date(Date.now() + 60 * 60 * 1000);
        const todayKey = lagosNow.toISOString().slice(0, 10);
        const todayNet = (data || []).reduce((sum, earn) => {
            if (!earn?.created_at) return sum;
            const earnLagos = new Date(new Date(earn.created_at).getTime() + 60 * 60 * 1000);
            if (Number.isNaN(earnLagos.getTime())) return sum;
            return earnLagos.toISOString().slice(0, 10) === todayKey ? sum + Number(earn.amount || 0) : sum;
        }, 0);
        const todayNetEarnings = Number(todayNet.toFixed(2));
        const todayEarnings = todayNetEarnings;

        const rows = await listWithdrawalSlotRows('courier_withdrawal_requests', 'courier_id', profile.id);
        const totalWithdrawn = rows
            .filter((row) => ['approved', 'paid'].includes(String(row.status || '').toLowerCase()))
            .reduce((sum, row) => sum + Number(row.amount || 0), 0);
        const stored = Math.max(0, Number((totalEarned - totalWithdrawn).toFixed(2)));
        const pendingWithdrawals = sumPendingWithdrawals(rows);
        const pendingDebits = await pendingDebitAdjustmentTotal('courier', profile.id);
        const currentBalance = spendableBalance(stored, pendingWithdrawals, pendingDebits);
        return {
            totalEarned: netEarnings,
            netEarnings,
            todayEarnings,
            todayNetEarnings,
            platformChargeRate,
            platformCharge,
            grossProfit,
            totalWithdrawn: Number(totalWithdrawn.toFixed(2)),
            currentBalance,
            pendingWithdrawals,
            storedBalance: stored,
        };
    }

    private async assertWithdrawalAllowed(userId: string, amount: number) {
        const profile = await this.getProfile(userId);
        const { data, error } = await supabase.from('courier_earnings').select('amount').eq('courier_id', profile.id);
        if (error) throw new Error(error.message);
        const totalEarned = (data || []).reduce((sum, earn) => sum + Number(earn.amount || 0), 0);
        const rows = await listWithdrawalSlotRows('courier_withdrawal_requests', 'courier_id', profile.id);
        const withdrawn = rows
            .filter((row) => ['approved', 'paid'].includes(String(row.status || '').toLowerCase()))
            .reduce((sum, row) => sum + Number(row.amount || 0), 0);
        const pendingDebits = await pendingDebitAdjustmentTotal('courier', profile.id);
        assertCanRequestWithdrawal({
            amount,
            storedBalance: Math.max(0, totalEarned - withdrawn),
            rows,
            pendingDebitAdjustments: pendingDebits,
            timeZone: LAGOS_TIMEZONE,
        });
    }

    async getEarningsHistory(userId: string, pagination: any) {
        const profile = await this.getProfile(userId);

        const from = pagination.offset;
        const to = from + pagination.limit - 1;

        const { data, count, error } = await supabase
            .from('courier_earnings')
            .select('*', { count: 'exact' })
            .eq('courier_id', profile.id)
            .order('created_at', { ascending: false })
            .range(from, to);

        if (error) throw new Error(error.message);
        return { data: data || [], totalCount: count || 0 };
    }

    async savePayoutAccount(
        userId: string,
        details: { accountNumber: string; bankCode: string; bankName: string; accountName: string }
    ) {
        const profile = await this.getProfile(userId);
        const current = {
            bank_name: profile?.bank_name ?? profile?.payout_account?.bank_name ?? null,
            bank_code: profile?.bank_code ?? profile?.payout_account?.bank_code ?? null,
            account_number: profile?.account_number ?? profile?.payout_account?.account_number ?? null,
            account_name: profile?.account_name ?? profile?.payout_account?.account_name ?? null,
        };

        // The first account is set straight away. Changing an existing one goes through review and a
        // cooling-off period; until then payouts keep using the current account.
        const outcome = await bankChangeService.submitPayoutAccount({
            ownerType: 'courier',
            ownerId: profile.id,
            ownerLabel: [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || 'Courier',
            requestedBy: userId,
            current,
            next: details,
        });

        const { data: fresh, error } = await supabase.from('couriers').select('*').eq('id', profile.id).single();
        if (error) throw new Error(error.message);
        return { ...fresh, pending_bank_change: outcome.pending, bank_change_id: outcome.requestId ?? null };
    }
    async initiateWithdrawal(userId: string, amount: number) {
        const profile = await this.getProfile(userId);
        const accountNumber = profile?.account_number || profile?.payout_account?.account_number;
        const bankName = profile?.bank_name || profile?.payout_account?.bank_name;

        if (!accountNumber || !bankName) {
            throw new Error('No payout bank account configured. Please add your payout account first.');
        }

        await this.assertWithdrawalAllowed(userId, amount);

        const { data: user } = await supabase
            .from('users')
            .select('email, phone, first_name, last_name')
            .eq('id', userId)
            .maybeSingle();

        const targetEmail = user?.email;
        const targetPhone = user?.phone || profile?.phone;
        const otpKey = targetPhone || `courier_withdrawal:${userId}`;

        const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

        const { error: otpInsertErr } = await supabase.from('otps').insert([{
            phone: otpKey,
            otp_code: otpCode,
            expires_at: expiresAt,
            is_verified: false,
        }]);
        if (otpInsertErr) {
            console.error('[courier.initiateWithdrawal] OTP insert error:', otpInsertErr.message);
            throw new Error('Failed to generate verification OTP. Please try again.');
        }

        if (targetPhone) {
            try {
                const termiiApiKey = process.env.TERMII_API_KEY;
                if (termiiApiKey) {
                    const cleanPhone = String(targetPhone).startsWith('+')
                        ? String(targetPhone).substring(1)
                        : (String(targetPhone).startsWith('0') ? '234' + String(targetPhone).substring(1) : String(targetPhone));

                    await axios.post('https://api.ng.termii.com/api/sms/send', {
                        to: cleanPhone,
                        from: process.env.TERMII_SENDER_ID || 'Sendo',
                        sms: `Your Sendo courier payout verification code is ${otpCode}. Valid for 10 minutes.`,
                        type: 'plain',
                        channel: 'dnd',
                        api_key: termiiApiKey,
                    });
                }
            } catch (smsErr: any) {
                console.error('[COURIER WITHDRAWAL SMS] Termii error:', smsErr.response?.data || smsErr.message);
            }
        }

        if (targetEmail) {
            const emailService = new EmailService();
            const riderName = [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || 'Rider';
            await emailService.sendEmail(
                targetEmail,
                'Sendo Payout Withdrawal Code',
                `<p>Hello ${riderName},</p><p>Your 6-digit verification code to confirm payout withdrawal of <b>₦${amount.toLocaleString()}</b> is:</p><h1 style="color: #fb272c;">${otpCode}</h1><p>Valid for 10 minutes. Do not share this code.</p>`
            );
        }

        return {
            success: true,
            message: `Verification code sent via SMS to ${targetPhone || 'your phone number'} and email.`,
            amount,
            payoutAccount: {
                accountNumber,
                bankName,
                accountName: profile?.account_name || profile?.payout_account?.account_name || 'Courier',
            },
        };
    }

    async confirmWithdrawal(userId: string, amount: number, otpCode: string) {
        const profile = await this.getProfile(userId);
        const { data: user } = await supabase
            .from('users')
            .select('phone')
            .eq('id', userId)
            .maybeSingle();

        const otpKeys = Array.from(
            new Set([user?.phone, profile?.phone, `courier_withdrawal:${userId}`].filter(Boolean) as string[])
        );

        const { data: otpRecords } = await supabase
            .from('otps')
            .select('*')
            .in('phone', otpKeys)
            .eq('otp_code', otpCode.trim())
            .eq('is_verified', false)
            .gt('expires_at', new Date().toISOString())
            .order('created_at', { ascending: false })
            .limit(1);

        const latestOtp = otpRecords && otpRecords[0];
        if (!latestOtp) {
            throw new Error('Invalid or expired verification OTP code. Please check and try again.');
        }

        await this.assertWithdrawalAllowed(userId, amount);

        const accountNumber = profile?.account_number || profile?.payout_account?.account_number || '';
        const bankCode = profile?.bank_code || profile?.payout_account?.bank_code || '';
        const bankName = profile?.bank_name || profile?.payout_account?.bank_name || 'Bank';
        const accountName = profile?.account_name || profile?.payout_account?.account_name || 'Courier';

        const { data: withdrawal, error } = await supabase
            .from('courier_withdrawal_requests')
            .insert([{
                courier_id: profile.id,
                user_id: userId,
                amount,
                bank_name: bankName,
                account_number: accountNumber,
                account_name: accountName,
                bank_code: bankCode,
                status: 'pending',
                otp_code: otpCode,
            }])
            .select()
            .single();

        if (error) {
            if (error.code === '23505') {
                throw new Error('You already have a withdrawal waiting for approval. Wait until it is paid or rejected before requesting another.');
            }
            throw new Error(error.message);
        }

        try {
            await supabase.from('otps').update({ is_verified: true }).eq('id', latestOtp.id);
        } catch {
            // ignore
        }

        return withdrawal;
    }

    async getWithdrawals(userId: string) {
        const profile = await this.getProfile(userId);
        const { data, error } = await supabase
            .from('courier_withdrawal_requests')
            .select('*')
            .eq('courier_id', profile.id)
            .order('created_at', { ascending: false });

        if (error) {
            console.warn('[courier.getWithdrawals] Error:', error.message);
            return [];
        }
        return data || [];
    }

    private async addEarning(courierId: string, amount: number, orderId: string) {
        const { error } = await supabase
            .from('courier_earnings')
            .insert([{ courier_id: courierId, amount, order_id: orderId }]);

        if (error) console.error('Error adding earning', error);
    }
}
