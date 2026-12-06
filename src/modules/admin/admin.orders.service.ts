import { supabase } from '../../config/supabase';
import { merchantIdsForScope } from './admin.scope';
import { orderSettlementService } from '../orders/settlement.service';
import { SocketService } from '../notifications/socket.service';
import { OrderStatus } from '../../common/constants/orderStatus';
import { AuditActor, writeAuditLog } from './admin.audit';
import { OrdersService } from '../orders/orders.service';
import { NotificationsService } from '../notifications/notifications.service';

const ordersService = new OrdersService();
const notificationsService = new NotificationsService();
const socketService = SocketService.getInstance();

const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface OrderFilters {
    status?: string;
    payment_status?: string;
    search?: string;
    module?: string;
    city?: string;
    state?: string;
    zone?: string;
    merchant_id?: string;
    page?: number;
    limit?: number;
}

export class AdminOrdersService {
    async listOrders(filters: OrderFilters) {
        const page = filters.page || 1;
        const limit = filters.limit || 20;
        const offset = (page - 1) * limit;

        const merchantIds = await merchantIdsForScope({
            module: filters.module,
            city: filters.city,
            state: filters.state,
            zone: filters.zone,
        });

        if (merchantIds && merchantIds.length === 0) {
            return {
                success: true,
                data: [],
                pagination: { page, limit, total: 0, totalPages: 0 },
            };
        }

        let query = supabase
            .from('orders')
            .select(`
                *,
                merchant:merchants!orders_merchant_id_fkey(id, name, type, logo_url, city, state),
                consumer:users!orders_consumer_id_fkey(id, first_name, last_name, phone, email)
            `, { count: 'exact' })
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (merchantIds) {
            query = query.in('merchant_id', merchantIds);
        }
        if (filters.merchant_id) {
            query = query.eq('merchant_id', filters.merchant_id);
        }

        const paymentStatusValues = new Set([
            'paid',
            'failed',
            'offline',
            'cash',
            'refund_requested',
            'refunded',
        ]);
        if (filters.status && paymentStatusValues.has(filters.status) && !filters.payment_status) {
            query = query.eq('payment_status', filters.status);
        } else if (filters.status) {
            const grouped: Record<string, string[]> = {
                preparing: ['preparing', 'ready_for_pickup'],
                processing: ['preparing', 'ready_for_pickup'],
                on_the_way: ['on_the_way', 'picked_up'],
                // DB enum uses British spelling only (`cancelled`); map US alias.
                cancelled: ['cancelled'],
                canceled: ['cancelled'],
            };
            const values = grouped[filters.status] || [filters.status];
            query = values.length === 1 ? query.eq('status', values[0]) : query.in('status', values);
        }
        if (filters.payment_status) {
            query = query.eq('payment_status', filters.payment_status);
        }
        if (filters.search) {
            query = query.or(`order_number.ilike.%${filters.search}%`);
        }

        const { data, error, count } = await query;

        if (error) {
            console.error('Error fetching admin orders:', error);
            return { success: false, message: error.message, data: null };
        }

        const rows = (data || []).map((row: Record<string, unknown>) => ({
            ...row,
            order_status: row.order_status || row.status,
            total_amount: row.total_amount ?? row.total_price,
        }));

        return {
            success: true,
            data: rows,
            pagination: {
                page,
                limit,
                total: count || 0,
                totalPages: Math.ceil((count || 0) / limit),
            },
        };
    }

    async getCounts(filters: Pick<OrderFilters, 'module' | 'city' | 'state' | 'zone'> = {}) {
        const merchantIds = await merchantIdsForScope(filters);

        if (merchantIds && merchantIds.length === 0) {
            return {
                success: true,
                data: { total: 0, byStatus: {} },
            };
        }

        let query = supabase
            .from('orders')
            .select('status, payment_status, payment_method', { count: 'exact' })
            .range(0, 9999);

        if (merchantIds) {
            query = query.in('merchant_id', merchantIds);
        }

        const { data, error, count } = await query;

        if (error) {
            return { success: false, message: error.message, data: null };
        }

        const byStatus: Record<string, number> = {};
        const bump = (key: string) => {
            byStatus[key] = (byStatus[key] || 0) + 1;
        };

        for (const row of data || []) {
            const raw = String(row.status || 'pending').toLowerCase();
            bump(raw);
            const pay = String(row.payment_status || '').toLowerCase();
            const method = String(row.payment_method || '').toLowerCase();
            if (pay === 'failed') bump('failed');
            if (pay === 'offline' || pay === 'cash' || method === 'cash') bump('offline');
            if (pay === 'refund_requested') bump('refund_requested');
            if (pay === 'refunded') bump('refunded');
        }

        return {
            success: true,
            data: {
                total: count || (data || []).length,
                byStatus,
            },
        };
    }

    /** Stage timestamps and push attempts for one order. Missing tables just give empty lists. */
    private async attachOrderTrail<T extends { id: string }>(order: T) {
        const [events, logs] = await Promise.all([
            supabase
                .from('order_status_events')
                .select('id, from_status, to_status, created_at')
                .eq('order_id', order.id)
                .order('created_at', { ascending: true }),
            supabase
                .from('order_notification_logs')
                .select('id, recipient_type, recipient_id, title, body, status, created_at')
                .eq('order_id', order.id)
                .order('created_at', { ascending: true }),
        ]);
        return {
            ...order,
            status_events: events.error ? [] : events.data || [],
            notification_logs: logs.error ? [] : logs.data || [],
        };
    }

    async getOrder(id: string) {
        const uuidRe =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        const byColumn = uuidRe.test(id) ? 'id' : 'order_number';

        const selectFull = `
                *,
                merchant:merchants!orders_merchant_id_fkey(id, name, type, phone, address, logo_url, latitude, longitude),
                consumer:users!orders_consumer_id_fkey(id, first_name, last_name, phone, email),
                courier:couriers!orders_courier_id_fkey(id, name, vehicle_type, plate_number, location:courier_locations(lat, lng, updated_at)),
                order_items(*, product:products(name))
            `;
        const selectLite = `
                    *,
                    merchant:merchants!orders_merchant_id_fkey(id, name, type, phone, address, logo_url, latitude, longitude),
                    consumer:users!orders_consumer_id_fkey(id, first_name, last_name, phone, email),
                    courier:couriers!orders_courier_id_fkey(id, name, vehicle_type, plate_number),
                    order_items(*)
                `;

        const { data, error } = await supabase
            .from('orders')
            .select(selectFull)
            .eq(byColumn, id)
            .single();

        if (error) {
            // Fallback without location join if relation is missing
            const fallback = await supabase
                .from('orders')
                .select(selectLite)
                .eq(byColumn, id)
                .single();

            if (fallback.error) {
                console.error('Error fetching order:', fallback.error);
                return { success: false, message: fallback.error.message, data: null };
            }
            return { success: true, data: await this.attachOrderTrail(fallback.data as any) };
        }

        return { success: true, data: await this.attachOrderTrail(data as any) };
    }

    async cancelOrder(id: string) {
        const { data, error } = await supabase
            .from('orders')
            .update({ status: 'cancelled' })
            .eq('id', id)
            .select()
            .single();

        if (error) {
            console.error('Error cancelling order:', error);
            return { success: false, message: error.message };
        }

        return { success: true, message: 'Order cancelled', data };
    }

    async listUnsettledOrders(staleMinutes = 30) {
        const cutoff = new Date(Date.now() - staleMinutes * 60 * 1000).toISOString();
        const { data: stuckOrders, error } = await supabase
            .from('orders')
            .select(
                'id, order_number, status, total_price, subtotal, merchant_subtotal, delivery_fee, courier_earning, merchant_id, courier_id, consumer_id, created_at, updated_at',
            )
            .in('status', [OrderStatus.PICKED_UP, OrderStatus.ON_THE_WAY])
            .lt('updated_at', cutoff)
            .order('updated_at', { ascending: true })
            .limit(100);

        if (error) {
            return { success: false, message: error.message, data: [] };
        }

        return { success: true, data: stuckOrders || [] };
    }

    async forceCompleteAndSettle(id: string, actor?: AuditActor, reason?: string) {
        const { data: existing, error: fetchError } = await supabase
            .from('orders')
            .select('*')
            .eq('id', id)
            .single();

        if (fetchError || !existing) {
            return { success: false, message: 'Order not found', data: null };
        }

        if (existing.status === OrderStatus.CANCELLED) {
            return { success: false, message: 'Cannot force-complete a cancelled order', data: null };
        }

        const beforeStatus = existing.status;
        if (beforeStatus !== OrderStatus.DELIVERED) {
            let { error: updateErr } = await supabase
                .from('orders')
                .update({
                    status: OrderStatus.DELIVERED,
                    delivery_proof_method: 'admin_force',
                })
                .eq('id', id);

            if (
                updateErr &&
                ((updateErr as any).code === 'PGRST204' || updateErr.message?.includes('delivery_proof_method'))
            ) {
                const retry = await supabase
                    .from('orders')
                    .update({ status: OrderStatus.DELIVERED })
                    .eq('id', id);
                updateErr = retry.error;
            }

            if (updateErr) {
                return { success: false, message: updateErr.message, data: null };
            }
        }

        const settlement = await orderSettlementService.settleOrder(id, {
            stage: 'admin_force',
            order: existing,
        });

        try {
            const socketService = SocketService.getInstance();
            const updatedOrder = { ...existing, status: OrderStatus.DELIVERED };
            socketService.emitToUser(existing.consumer_id, 'order_status_changed', updatedOrder);
            socketService.emitToMerchant(existing.merchant_id, 'order_status_changed', updatedOrder);
            if (existing.courier_id) {
                socketService.emitToCourier(existing.courier_id, 'order_status_changed', updatedOrder);
            }
        } catch {
            // Best-effort socket emit
        }

        if (actor) {
            await writeAuditLog({
                action: 'update',
                entityType: 'order',
                entityId: id,
                entityLabel: existing.order_number || id,
                reason: reason?.trim() || 'Admin force-completed and settled order',
                before: { status: beforeStatus },
                after: { status: OrderStatus.DELIVERED, settlement },
                actor,
            }).catch(() => {});
        }

        return {
            success: true,
            message: 'Order marked delivered and settled',
            data: { orderId: id, previousStatus: beforeStatus, settlement },
        };
    }

    private async resolveOrderRow(orderKey: string) {
        const byColumn = UUID_RE.test(orderKey) ? 'id' : 'order_number';
        const { data, error } = await supabase
            .from('orders')
            .select('*')
            .eq(byColumn, orderKey)
            .single();
        if (error || !data) {
            return { success: false as const, message: 'Order not found', data: null };
        }
        return { success: true as const, data };
    }

    private async logOrderAction(
        order: { id: string; order_number?: string | null; status?: string | null },
        action: string,
        actor: AuditActor,
        reason: string,
        before: Record<string, unknown>,
        after: Record<string, unknown>,
    ) {
        await writeAuditLog({
            action: 'update',
            entityType: 'order',
            entityId: order.id,
            entityLabel: order.order_number || order.id,
            reason: `${action}: ${reason}`,
            before,
            after,
            actor,
        }).catch(() => {});
    }

    async quotePosDeliveryFee(input: {
        merchant_id?: string;
        merchant_ids?: string[];
        address_id?: string;
        delivery_address?: string;
        delivery_lat?: number;
        delivery_lng?: number;
        courier_id?: string;
    }) {
        try {
            const merchantIds = [
                ...new Set(
                    [
                        ...(Array.isArray(input.merchant_ids) ? input.merchant_ids : []),
                        input.merchant_id,
                    ]
                        .map((id) => String(id || '').trim())
                        .filter(Boolean),
                ),
            ];
            if (!merchantIds.length) {
                return { success: false, message: 'merchant_id or merchant_ids is required', data: null };
            }

            const { locationService, parseLatLng } = await import('../orders/location.service');

            let customerPoint: { lat: number; lng: number } | null = null;
            let addressLabel: string | null = input.delivery_address?.trim() || null;
            // Prefer explicit dropoff pin from POS/map — never trust null/0,0 address rows.
            const explicitDropoff = parseLatLng(input.delivery_lat, input.delivery_lng);
            if (explicitDropoff) {
                customerPoint = explicitDropoff;
            }
            if (input.address_id) {
                const { data: address, error: aErr } = await supabase
                    .from('addresses')
                    .select('address, latitude, longitude')
                    .eq('id', input.address_id)
                    .single();
                if (aErr || !address) return { success: false, message: 'Address not found', data: null };
                if (!addressLabel) addressLabel = address.address;
                if (!customerPoint) {
                    customerPoint = parseLatLng(address.latitude, address.longitude);
                }
            }
            if (!customerPoint) {
                return {
                    success: false,
                    message: 'Customer location is required — set a delivery address and map pin',
                    data: null,
                };
            }

            const { data: merchants, error: mErr } = await supabase
                .from('merchants')
                .select('id, latitude, longitude, name')
                .in('id', merchantIds);
            if (mErr) return { success: false, message: mErr.message || 'Could not load stores', data: null };

            const stores = (merchants || [])
                .map((merchant: any) => {
                    const point = parseLatLng(merchant.latitude, merchant.longitude);
                    if (!point) return null;
                    return {
                        id: String(merchant.id),
                        name: String(merchant.name || 'Store'),
                        point,
                    };
                })
                .filter(Boolean) as Array<{ id: string; name: string; point: { lat: number; lng: number } }>;

            if (!stores.length) {
                return { success: false, message: 'Merchant has no map coordinates on file', data: null };
            }
            if (stores.length < merchantIds.length) {
                const found = new Set(stores.map((s) => s.id));
                const missing = merchantIds.find((id) => !found.has(id));
                return {
                    success: false,
                    message: `Store ${missing || ''} has no map coordinates on file`.trim(),
                    data: null,
                };
            }

            let courierPoint: { lat: number; lng: number } | null = null;
            let resolvedCourierId: string | null = input.courier_id ? String(input.courier_id) : null;
            if (input.courier_id) {
                const { data: loc } = await supabase
                    .from('courier_locations')
                    .select('lat, lng, updated_at')
                    .eq('courier_id', input.courier_id)
                    .maybeSingle();
                courierPoint = parseLatLng(loc?.lat, loc?.lng);
            }
            // Prefer a live courier near the store cluster so route starts at the closest store to them.
            if (!courierPoint && stores.length) {
                const center = {
                    lat: stores.reduce((sum, s) => sum + s.point.lat, 0) / stores.length,
                    lng: stores.reduce((sum, s) => sum + s.point.lng, 0) / stores.length,
                };
                try {
                    const ranked = await locationService.rankEligibleCouriersForMerchant(center, {
                        limit: 1,
                    });
                    const best = ranked?.[0];
                    if (best?.location) {
                        courierPoint = best.location;
                        resolvedCourierId = best.courierId || resolvedCourierId;
                    }
                } catch {
                    // Flat pickup fallback still works without live courier GPS.
                }
            }

            const trip = await locationService.calculateMultiStoreTrip(
                courierPoint,
                stores,
                customerPoint,
            );
            const first = trip.orderedStores[0];
            return {
                success: true,
                data: {
                    // One courier trip across all cart stores — not N independent deliveries.
                    fee: trip.fee,
                    pickup_fee: trip.pickupFee,
                    inter_store_fee: trip.interStoreFee,
                    dropoff_fee: trip.dropoffFee,
                    courier_earning: trip.courierEarning,
                    pickup_distance_km: trip.pickupDistanceKm,
                    inter_store_distance_km: trip.interStoreDistanceKm,
                    dropoff_distance_km: trip.dropoffDistanceKm,
                    total_distance_km: trip.totalDistanceKm,
                    eta_minutes: trip.etaMinutes,
                    includes_courier_pickup: trip.includesPickupLeg,
                    used_pickup_flat_fee: Boolean(trip.usedPickupFlatFee),
                    pickup_flat_fee: trip.pickupFlatFee || 0,
                    courier_id: resolvedCourierId,
                    address_label: addressLabel,
                    merchant_name: first?.name,
                    merchant_id: first?.id,
                    multi_store: trip.orderedStores.length > 1,
                    route: trip.orderedStores.map((s) => ({
                        merchant_id: s.id,
                        store_name: s.name,
                        sequence: s.sequence,
                        distance_to_customer_km: s.distance_to_customer_km,
                        distance_to_courier_km: s.distance_to_courier_km ?? null,
                    })),
                    legs: trip.legs,
                    allocations: trip.allocations,
                },
            };
        } catch (e: any) {
            return { success: false, message: e?.message || 'Could not quote delivery fee', data: null };
        }
    }

    async createPosOrder(
        input: {
            customer_id?: string | null;
            guest_name?: string | null;
            merchant_id: string;
            line_items: Array<{ product_id: string; quantity: number; extras?: unknown[] }>;
            fulfillment_type: 'pickup' | 'delivery';
            address_id?: string;
            delivery_address?: string;
            delivery_lat?: number;
            delivery_lng?: number;
            delivery_fee?: number;
            payment_method: 'cash' | 'wallet';
            notes?: string;
        },
        actor?: AuditActor,
        reason?: string,
    ) {
        try {
            const customerId = input.customer_id ? String(input.customer_id).trim() : '';
            const guestName = input.guest_name ? String(input.guest_name).trim() : '';
            if (!customerId && !guestName) {
                return { success: false, message: 'Select a customer or enter a one-off guest name', data: null };
            }
            const paymentMethod = input.payment_method === 'wallet' ? 'wallet' : 'cash';
            if (!customerId && paymentMethod === 'wallet') {
                return { success: false, message: 'One-off guests can only pay cash on delivery', data: null };
            }
            const order = await ordersService.createOrder(customerId || null, {
                merchantId: input.merchant_id,
                lineItems: input.line_items,
                fulfillmentType: input.fulfillment_type,
                addressId: input.address_id,
                deliveryAddress: input.delivery_address,
                delivery_lat: input.delivery_lat,
                delivery_lng: input.delivery_lng,
                deliveryFeeOverride: input.delivery_fee,
                paymentMethod,
                guestName: guestName || undefined,
                notes: input.notes,
                skipAutoCancel: true,
            });
            if (actor && reason) {
                await this.logOrderAction(
                    order,
                    'Admin POS order created',
                    actor,
                    reason,
                    {},
                    {
                        status: order.status,
                        merchant_id: input.merchant_id,
                        consumer_id: customerId || null,
                        guest_name: guestName || null,
                    },
                );
            }
            const detail = await this.getOrder(order.id);
            return detail;
        } catch (e: any) {
            return { success: false, message: e?.message || 'Could not create order', data: null };
        }
    }

    async acceptOrderAdmin(orderKey: string, actor: AuditActor, reason: string) {
        const resolved = await this.resolveOrderRow(orderKey);
        if (!resolved.success) return resolved;
        const before = { status: resolved.data.status };
        try {
            await ordersService.acceptOrder(resolved.data.merchant_id, resolved.data.id);
            await this.logOrderAction(resolved.data, 'Accept order', actor, reason, before, {
                status: OrderStatus.ACCEPTED,
            });
            return this.getOrder(resolved.data.id);
        } catch (e: any) {
            return { success: false, message: e?.message || 'Accept failed', data: null };
        }
    }

    async declineOrderAdmin(orderKey: string, actor: AuditActor, reason: string, declineReason?: string) {
        const resolved = await this.resolveOrderRow(orderKey);
        if (!resolved.success) return resolved;
        const before = { status: resolved.data.status };
        try {
            await ordersService.declineOrder(
                resolved.data.merchant_id,
                resolved.data.id,
                declineReason || reason,
            );
            await this.logOrderAction(resolved.data, 'Decline order', actor, reason, before, {
                status: OrderStatus.CANCELLED,
                decline_reason: declineReason || reason,
            });
            return this.getOrder(resolved.data.id);
        } catch (e: any) {
            return { success: false, message: e?.message || 'Decline failed', data: null };
        }
    }

    async prepareOrderAdmin(orderKey: string, actor: AuditActor, reason: string) {
        const resolved = await this.resolveOrderRow(orderKey);
        if (!resolved.success) return resolved;
        const before = { status: resolved.data.status };
        try {
            await ordersService.updateOrderStatus(
                resolved.data.merchant_id,
                resolved.data.id,
                OrderStatus.PREPARING,
            );
            await this.logOrderAction(resolved.data, 'Prepare order', actor, reason, before, {
                status: OrderStatus.PREPARING,
            });
            return this.getOrder(resolved.data.id);
        } catch (e: any) {
            return { success: false, message: e?.message || 'Prepare failed', data: null };
        }
    }

    async readyOrderAdmin(orderKey: string, actor: AuditActor, reason: string) {
        const resolved = await this.resolveOrderRow(orderKey);
        if (!resolved.success) return resolved;
        const before = { status: resolved.data.status };
        try {
            await ordersService.updateOrderStatus(
                resolved.data.merchant_id,
                resolved.data.id,
                OrderStatus.READY_FOR_PICKUP,
            );
            await this.logOrderAction(resolved.data, 'Mark ready', actor, reason, before, {
                status: OrderStatus.READY_FOR_PICKUP,
            });
            return this.getOrder(resolved.data.id);
        } catch (e: any) {
            return { success: false, message: e?.message || 'Ready failed', data: null };
        }
    }

    async pickupOrderAdmin(
        orderKey: string,
        actor: AuditActor,
        reason: string,
        body: { code?: string; evidence_url?: string },
    ) {
        const resolved = await this.resolveOrderRow(orderKey);
        if (!resolved.success) return resolved;
        const orderId = resolved.data.id;
        const merchantId = resolved.data.merchant_id;

        if (String(resolved.data.fulfillment_type || 'delivery') === 'pickup') {
            return {
                success: false,
                message: 'Pickup handover to courier does not apply to store pickup orders',
                data: null,
            };
        }

        const code = body.code;
        if (resolved.data.driver_pickup_code) {
            const expectedCode = String(resolved.data.driver_pickup_code).trim();
            const providedCode = code != null ? String(code).trim() : '';
            if (!providedCode || providedCode !== expectedCode) {
                return {
                    success: false,
                    message: 'Invalid rider claim code. Please check the 4-digit code.',
                    data: null,
                };
            }
        }

        const evidenceUrl = body.evidence_url ? String(body.evidence_url).trim() : '';
        const updatePayload: Record<string, unknown> = { status: OrderStatus.PICKED_UP };
        if (evidenceUrl) updatePayload.merchant_handover_image = evidenceUrl;

        const before = { status: resolved.data.status };
        let { error: updateError } = await supabase
            .from('orders')
            .update(updatePayload)
            .eq('id', orderId)
            .eq('merchant_id', merchantId);

        if (updateError?.message?.includes('merchant_handover_image')) {
            const retry = await supabase
                .from('orders')
                .update({ status: OrderStatus.PICKED_UP })
                .eq('id', orderId)
                .eq('merchant_id', merchantId);
            updateError = retry.error;
        }
        if (updateError) {
            return { success: false, message: updateError.message, data: null };
        }

        if (evidenceUrl) {
            try {
                await supabase.from('order_evidence').insert({
                    order_id: orderId,
                    stage: 'merchant_handover_courier',
                    actor_type: 'admin',
                    actor_id: actor.id,
                    image_url: evidenceUrl,
                    notes: reason,
                    metadata: { courier_id: resolved.data.courier_id, timestamp: new Date().toISOString() },
                });
            } catch {
                // optional evidence row
            }
        }

        const detail = await this.getOrder(orderId);
        const row = (detail.data || resolved.data) as any;
        socketService.emitToUser(row.consumer_id, 'order_status_changed', row);
        if (row.courier_id) socketService.emitToCourier(row.courier_id, 'order_status_changed', row);

        await this.logOrderAction(resolved.data, 'Courier pickup', actor, reason, before, {
            status: OrderStatus.PICKED_UP,
        });
        return detail;
    }

    async onTheWayOrderAdmin(orderKey: string, actor: AuditActor, reason: string) {
        const resolved = await this.resolveOrderRow(orderKey);
        if (!resolved.success) return resolved;
        if (String(resolved.data.fulfillment_type || 'delivery') === 'pickup') {
            return { success: false, message: 'On-the-way does not apply to pickup orders', data: null };
        }
        const before = { status: resolved.data.status };
        const { error } = await supabase
            .from('orders')
            .update({ status: OrderStatus.ON_THE_WAY })
            .eq('id', resolved.data.id);
        if (error) return { success: false, message: error.message, data: null };

        const detail = await this.getOrder(resolved.data.id);
        const row = detail.data as any;
        if (row?.consumer_id) {
            socketService.emitToUser(row.consumer_id, 'order_status_changed', row);
            await notificationsService
                .sendPushNotification(
                    row.consumer_id,
                    'Order on the way!',
                    'Your courier is nearby and will arrive shortly.',
                    { orderId: row.id, status: OrderStatus.ON_THE_WAY, type: 'order_status_update' },
                )
                .catch(() => {});
        }
        await this.logOrderAction(resolved.data, 'On the way', actor, reason, before, {
            status: OrderStatus.ON_THE_WAY,
        });
        return detail;
    }

    async deliverOrderAdmin(
        orderKey: string,
        actor: AuditActor,
        reason: string,
        body: { code?: string; evidence_url?: string },
    ) {
        const resolved = await this.resolveOrderRow(orderKey);
        if (!resolved.success) return resolved;
        const isPickup = String(resolved.data.fulfillment_type || 'delivery') === 'pickup';
        const before = { status: resolved.data.status };

        try {
            if (isPickup) {
                await ordersService.updateOrderStatus(
                    resolved.data.merchant_id,
                    resolved.data.id,
                    OrderStatus.DELIVERED,
                    body.code,
                );
            } else {
                const verificationCode = body.code;
                if (resolved.data.delivery_code) {
                    const expected = String(resolved.data.delivery_code).trim();
                    const provided = verificationCode != null ? String(verificationCode).trim() : '';
                    if (!provided || provided !== expected) {
                        if (!body.evidence_url) {
                            return {
                                success: false,
                                message: 'Invalid delivery code. Provide the customer PIN or proof.',
                                data: null,
                            };
                        }
                    }
                }
                await supabase
                    .from('orders')
                    .update({
                        status: OrderStatus.DELIVERED,
                        ...(body.evidence_url ? { courier_delivery_image: body.evidence_url } : {}),
                        delivery_proof_method: 'admin',
                    })
                    .eq('id', resolved.data.id);

                await orderSettlementService.settleOrder(resolved.data.id, {
                    stage: 'admin_deliver',
                    order: resolved.data,
                });
            }

            const detail = await this.getOrder(resolved.data.id);
            const row = detail.data as any;
            if (row?.consumer_id) socketService.emitToUser(row.consumer_id, 'order_status_changed', row);
            await this.logOrderAction(resolved.data, 'Deliver order', actor, reason, before, {
                status: OrderStatus.DELIVERED,
            });
            return detail;
        } catch (e: any) {
            return { success: false, message: e?.message || 'Deliver failed', data: null };
        }
    }
}
