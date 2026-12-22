import { supabase } from '../../config/supabase';
import { haversineDistanceKm } from '../../common/utils/geo.util';
import { NotificationsService } from '../notifications/notifications.service';
import { SocketService } from '../notifications/socket.service';
import {
    CreatePackageInput,
    PACKAGE_PRICING,
    PackageVehicleType,
} from './package.types';

const notificationsService = new NotificationsService();

export class PackageService {
    private emitSocket(userId: string, event: string, payload: any) {
        try {
            SocketService.getInstance().emitToUser(userId, event, payload);
        } catch {
            // Ignore socket errors if server not initialized
        }
    }

    private async notifyUser(userId: string, title: string, body: string, data?: Record<string, any>) {
        await notificationsService.sendPushNotification(userId, title, body, data).catch(() => {});
    }

    private generatePin(): string {
        return String(Math.floor(1000 + Math.random() * 9000));
    }

    /**
     * Flat fee ₦1,800 + distance calculation (₦100/km), 10% platform fee, 90% courier cut.
     */
    calculateQuote(input: {
        pickupLat: number;
        pickupLng: number;
        dropoffLat: number;
        dropoffLng: number;
        vehicleType?: PackageVehicleType;
    }) {
        const rawKm = haversineDistanceKm(
            { lat: Number(input.pickupLat), lng: Number(input.pickupLng) },
            { lat: Number(input.dropoffLat), lng: Number(input.dropoffLng) },
        );
        const distanceKm = Math.round(rawKm * 10) / 10;
        const distanceFee = Math.round(distanceKm * PACKAGE_PRICING.PER_KM_RATE);
        const deliveryFee = PACKAGE_PRICING.FLAT_BASE_FEE + distanceFee;
        const platformFee = Math.round(deliveryFee * PACKAGE_PRICING.PLATFORM_FEE_RATE);
        const courierEarning = deliveryFee - platformFee;

        return {
            vehicleType: input.vehicleType || 'bike',
            distanceKm,
            baseFee: PACKAGE_PRICING.FLAT_BASE_FEE,
            distanceFee,
            deliveryFee,
            platformFee,
            courierEarning,
        };
    }

    private async applyWalletLedger(input: {
        userId: string;
        packageOrderId: string;
        entryType: 'debit' | 'credit' | 'refund';
        amount: number;
        deltaBalance: number;
        idempotencyKey: string;
        description: string;
    }): Promise<boolean> {
        const { data: existing } = await supabase
            .from('package_wallet_ledger')
            .select('id')
            .eq('idempotency_key', input.idempotencyKey)
            .maybeSingle();

        if (existing) return false;

        let { data: wallet } = await supabase
            .from('wallets')
            .select('id, balance')
            .eq('user_id', input.userId)
            .maybeSingle();

        if (!wallet) {
            const { data: created, error: createErr } = await supabase
                .from('wallets')
                .insert([{ user_id: input.userId, balance: 0 }])
                .select('id, balance')
                .single();
            if (createErr || !created) {
                throw new Error(createErr?.message || 'Could not access Sendo Wallet.');
            }
            wallet = created;
        }

        const currentBalance = Number(wallet.balance || 0);
        const nextBalance = Number((currentBalance + input.deltaBalance).toFixed(2));
        if (nextBalance < 0) {
            throw new Error(
                `Insufficient Sendo Wallet balance. You need ₦${Math.abs(input.deltaBalance).toLocaleString()} (Available: ₦${currentBalance.toLocaleString()}).`,
            );
        }

        const { error: ledgerErr } = await supabase.from('package_wallet_ledger').insert([
            {
                user_id: input.userId,
                package_order_id: input.packageOrderId,
                entry_type: input.entryType,
                amount: input.amount,
                idempotency_key: input.idempotencyKey,
                description: input.description,
            },
        ]);

        if (ledgerErr) {
            if (ledgerErr.code === '23505') return false;
            throw new Error(ledgerErr.message);
        }

        const { error: walletErr } = await supabase
            .from('wallets')
            .update({ balance: nextBalance })
            .eq('id', wallet.id);

        if (walletErr) throw new Error(walletErr.message);
        return true;
    }

    async createAndPayWithWallet(customerId: string, input: CreatePackageInput) {
        if (!input.pickupAddress?.trim() || !input.dropoffAddress?.trim()) {
            throw new Error('Pickup and drop-off addresses are required.');
        }
        if (
            typeof input.pickupLat !== 'number' ||
            typeof input.pickupLng !== 'number' ||
            typeof input.dropoffLat !== 'number' ||
            typeof input.dropoffLng !== 'number'
        ) {
            throw new Error('Please select both pickup and drop-off locations on the map.');
        }
        if (!input.packageDescription?.trim()) {
            throw new Error('Please describe the package.');
        }

        const quote = this.calculateQuote({
            pickupLat: input.pickupLat,
            pickupLng: input.pickupLng,
            dropoffLat: input.dropoffLat,
            dropoffLng: input.dropoffLng,
            vehicleType: input.vehicleType,
        });

        const pickupPin = this.generatePin();
        const deliveryPin = this.generatePin();

        const { data: order, error: createErr } = await supabase
            .from('package_orders')
            .insert([
                {
                    customer_id: customerId,
                    direction: input.direction === 'pickup_and_bring' ? 'pickup_and_bring' : 'send',
                    vehicle_type: input.vehicleType || 'bike',
                    pickup_address: input.pickupAddress.trim(),
                    pickup_lat: input.pickupLat,
                    pickup_lng: input.pickupLng,
                    pickup_contact_name: input.pickupContactName.trim(),
                    pickup_contact_phone: input.pickupContactPhone.trim(),
                    dropoff_address: input.dropoffAddress.trim(),
                    dropoff_lat: input.dropoffLat,
                    dropoff_lng: input.dropoffLng,
                    dropoff_contact_name: input.dropoffContactName.trim(),
                    dropoff_contact_phone: input.dropoffContactPhone.trim(),
                    package_description: input.packageDescription.trim(),
                    package_size: input.packageSize || 'small',
                    is_fragile: Boolean(input.isFragile),
                    pickup_pin: pickupPin,
                    delivery_pin: deliveryPin,
                    distance_km: quote.distanceKm,
                    delivery_fee: quote.deliveryFee,
                    platform_fee: quote.platformFee,
                    courier_earning: quote.courierEarning,
                    status: 'DRAFT',
                },
            ])
            .select()
            .single();

        if (createErr || !order) {
            throw new Error(createErr?.message || 'Failed to create package order.');
        }

        const walletRef = `PKG_WALLET_${order.id}`;
        try {
            await this.applyWalletLedger({
                userId: customerId,
                packageOrderId: order.id,
                entryType: 'debit',
                amount: quote.deliveryFee,
                deltaBalance: -quote.deliveryFee,
                idempotencyKey: walletRef,
                description: `SENDO Package delivery #${order.id.slice(0, 8)}`,
            });
        } catch (walletErr) {
            // Remove DRAFT order if wallet debit fails
            await supabase.from('package_orders').delete().eq('id', order.id);
            throw walletErr;
        }

        const { data: paidOrder, error: updErr } = await supabase
            .from('package_orders')
            .update({
                status: 'PAID',
                wallet_tx_ref: walletRef,
                updated_at: new Date().toISOString(),
            })
            .eq('id', order.id)
            .select()
            .single();

        if (updErr || !paidOrder) {
            throw new Error(updErr?.message || 'Failed to finalize package payment.');
        }

        await this.broadcastToCouriers(paidOrder);
        return paidOrder;
    }

    private async broadcastToCouriers(order: any) {
        try {
            SocketService.getInstance().emitToAvailableDrivers('new_package_job', {
                orderId: order.id,
                direction: order.direction,
                pickupAddress: order.pickup_address,
                dropoffAddress: order.dropoff_address,
                courierEarning: order.courier_earning,
            });
        } catch {
            // ignore
        }

        const { data: couriers } = await supabase
            .from('couriers')
            .select('user_id, vehicle_type')
            .eq('is_online', true);

        const orderVeh = String(order.vehicle_type || 'bike').toLowerCase();
        const matching = (couriers || []).filter((c: any) => {
            const cVeh = String(c.vehicle_type || '').trim().toLowerCase();
            if (!cVeh) return true;
            if (orderVeh === 'car') return cVeh === 'car';
            return cVeh === 'bike' || cVeh === 'bicycle' || cVeh === 'motorcycle';
        });

        for (const c of matching) {
            this.emitSocket(c.user_id, 'new_package_job', {
                orderId: order.id,
                direction: order.direction,
                pickupAddress: order.pickup_address,
                dropoffAddress: order.dropoff_address,
                courierEarning: order.courier_earning,
            });
            await this.notifyUser(
                c.user_id,
                'New SENDO Package Job',
                `Earn ₦${Number(order.courier_earning).toLocaleString()} • ${order.pickup_address}`,
                { type: 'new_package', packageOrderId: order.id },
            );
        }
    }

    async getCustomerPackages(customerId: string) {
        const { data, error } = await supabase
            .from('package_orders')
            .select('*')
            .eq('customer_id', customerId)
            .order('created_at', { ascending: false });
        if (error) throw new Error(error.message);
        return data || [];
    }

    async getPackageDetails(orderId: string, viewerRole: 'customer' | 'courier' | 'admin') {
        const { data, error } = await supabase
            .from('package_orders')
            .select('*')
            .eq('id', orderId)
            .single();
        if (error || !data) throw new Error('Package order not found');

        if (viewerRole === 'courier') {
            return {
                ...data,
                pickup_pin: undefined,
                delivery_pin: undefined,
            };
        }
        return data;
    }

    async cancelBeforePickup(customerId: string, orderId: string) {
        const { data: order } = await supabase
            .from('package_orders')
            .select('*')
            .eq('id', orderId)
            .eq('customer_id', customerId)
            .single();

        if (!order) throw new Error('Package order not found.');
        if (!['PAID', 'COURIER_ASSIGNED', 'AT_PICKUP'].includes(order.status)) {
            throw new Error('Package cannot be cancelled after pickup.');
        }

        const now = new Date().toISOString();
        const { data: cancelled, error } = await supabase
            .from('package_orders')
            .update({ status: 'CANCELLED', cancelled_at: now, updated_at: now })
            .eq('id', orderId)
            .in('status', ['PAID', 'COURIER_ASSIGNED', 'AT_PICKUP'])
            .select()
            .single();

        if (error || !cancelled) throw new Error('Could not cancel package.');

        await this.applyWalletLedger({
            userId: customerId,
            packageOrderId: orderId,
            entryType: 'refund',
            amount: Number(order.delivery_fee),
            deltaBalance: Number(order.delivery_fee),
            idempotencyKey: `PKG_REFUND_${orderId}`,
            description: `SENDO Package refund #${orderId.slice(0, 8)}`,
        });

        this.emitSocket(customerId, 'package_updated', { orderId, status: 'CANCELLED' });
        return cancelled;
    }

    // Courier methods
    async getAvailablePackages(courierUserId: string) {
        const { data: courier } = await supabase
            .from('couriers')
            .select('id, vehicle_type, is_online')
            .eq('user_id', courierUserId)
            .maybeSingle();

        if (!courier?.is_online) return [];

        const { data, error } = await supabase
            .from('package_orders')
            .select('id, direction, vehicle_type, pickup_address, dropoff_address, package_description, package_size, is_fragile, distance_km, courier_earning, status, created_at')
            .eq('status', 'PAID')
            .order('created_at', { ascending: false });

        if (error) throw new Error(error.message);
        const rows = data || [];
        const cVeh = String(courier?.vehicle_type || '').trim().toLowerCase();
        return rows.filter((r: any) => {
            const oVeh = String(r.vehicle_type || 'bike').toLowerCase();
            if (!cVeh) return true;
            if (oVeh === 'car') return cVeh === 'car';
            return cVeh === 'bike' || cVeh === 'bicycle' || cVeh === 'motorcycle';
        });
    }

    async getCourierActivePackages(courierUserId: string) {
        const { data: courier } = await supabase
            .from('couriers')
            .select('id')
            .eq('user_id', courierUserId)
            .single();

        if (!courier) return [];

        const { data, error } = await supabase
            .from('package_orders')
            .select('id, direction, vehicle_type, pickup_address, pickup_contact_name, pickup_contact_phone, dropoff_address, dropoff_contact_name, dropoff_contact_phone, package_description, package_size, is_fragile, distance_km, courier_earning, status, created_at')
            .eq('courier_id', courier.id)
            .in('status', ['COURIER_ASSIGNED', 'AT_PICKUP', 'PICKED_UP', 'IN_TRANSIT'])
            .order('created_at', { ascending: false });

        if (error) throw new Error(error.message);
        return data || [];
    }

    async acceptPackage(courierUserId: string, orderId: string) {
        const { data: courier } = await supabase
            .from('couriers')
            .select('id')
            .eq('user_id', courierUserId)
            .single();

        if (!courier) throw new Error('Courier profile not found.');

        const now = new Date().toISOString();
        const { data: updated, error } = await supabase
            .from('package_orders')
            .update({
                courier_id: courier.id,
                status: 'COURIER_ASSIGNED',
                accepted_at: now,
                updated_at: now,
            })
            .eq('id', orderId)
            .eq('status', 'PAID')
            .select()
            .single();

        if (error || !updated) {
            throw new Error('This package job is no longer available.');
        }

        await this.notifyUser(
            updated.customer_id,
            'Courier Assigned',
            'Your courier is heading to the pickup location.',
            { type: 'package_accepted', packageOrderId: orderId },
        );
        this.emitSocket(updated.customer_id, 'package_updated', { orderId, status: 'COURIER_ASSIGNED' });
        return updated;
    }

    async arriveAtPickup(courierUserId: string, orderId: string) {
        const order = await this.assertCourierOwns(courierUserId, orderId);
        const { data: updated, error } = await supabase
            .from('package_orders')
            .update({ status: 'AT_PICKUP', updated_at: new Date().toISOString() })
            .eq('id', orderId)
            .eq('status', 'COURIER_ASSIGNED')
            .select()
            .single();

        if (error || !updated) throw new Error('Cannot mark arrived at pickup.');
        await this.notifyUser(
            order.customer_id,
            'Courier At Pickup',
            `Your courier has arrived at the pickup point. Pickup PIN: ${order.pickup_pin}`,
            { type: 'package_at_pickup', packageOrderId: orderId },
        );
        this.emitSocket(order.customer_id, 'package_updated', { orderId, status: 'AT_PICKUP' });
        return updated;
    }

    async confirmPickup(courierUserId: string, orderId: string, pin: string, photoUrl?: string) {
        const order = await this.assertCourierOwns(courierUserId, orderId);
        if (!['COURIER_ASSIGNED', 'AT_PICKUP'].includes(order.status)) {
            throw new Error('Package cannot be picked up in current status.');
        }
        if (String(pin).trim() !== String(order.pickup_pin).trim()) {
            throw new Error('Invalid 4-digit Pickup PIN.');
        }

        const now = new Date().toISOString();
        const { data: updated, error } = await supabase
            .from('package_orders')
            .update({
                status: 'IN_TRANSIT',
                pickup_photo_url: photoUrl || null,
                picked_up_at: now,
                updated_at: now,
            })
            .eq('id', orderId)
            .select()
            .single();

        if (error || !updated) throw new Error('Failed to confirm pickup.');

        await this.notifyUser(
            order.customer_id,
            'Package Picked Up — In Transit',
            `Your package is on the way! Delivery PIN: ${order.delivery_pin}`,
            { type: 'package_in_transit', packageOrderId: orderId },
        );
        this.emitSocket(order.customer_id, 'package_updated', { orderId, status: 'IN_TRANSIT' });
        return updated;
    }

    async confirmDelivery(courierUserId: string, orderId: string, pin: string, photoUrl?: string) {
        const order = await this.assertCourierOwns(courierUserId, orderId);
        if (!['PICKED_UP', 'IN_TRANSIT'].includes(order.status)) {
            throw new Error('Package must be in transit before confirming delivery.');
        }
        if (String(pin).trim() !== String(order.delivery_pin).trim()) {
            throw new Error('Invalid 4-digit Delivery PIN.');
        }

        const now = new Date().toISOString();
        const { data: updated, error } = await supabase
            .from('package_orders')
            .update({
                status: 'SETTLED',
                dropoff_photo_url: photoUrl || null,
                delivered_at: now,
                updated_at: now,
            })
            .eq('id', orderId)
            .in('status', ['PICKED_UP', 'IN_TRANSIT'])
            .select()
            .single();

        if (error || !updated) throw new Error('Failed to confirm delivery.');

        const payout = Number(order.courier_earning || 0);
        if (payout > 0) {
            await this.applyWalletLedger({
                userId: courierUserId,
                packageOrderId: orderId,
                entryType: 'credit',
                amount: payout,
                deltaBalance: payout,
                idempotencyKey: `PKG_PAYOUT_${orderId}`,
                description: `SENDO Package delivery payout #${orderId.slice(0, 8)}`,
            });
        }

        await this.notifyUser(
            order.customer_id,
            'Package Delivered',
            'Your package has been delivered safely.',
            { type: 'package_delivered', packageOrderId: orderId },
        );
        this.emitSocket(order.customer_id, 'package_updated', { orderId, status: 'SETTLED' });
        return updated;
    }

    private async assertCourierOwns(courierUserId: string, orderId: string) {
        const { data: courier } = await supabase
            .from('couriers')
            .select('id')
            .eq('user_id', courierUserId)
            .single();

        if (!courier) throw new Error('Courier profile not found.');

        const { data: order } = await supabase
            .from('package_orders')
            .select('*')
            .eq('id', orderId)
            .eq('courier_id', courier.id)
            .single();

        if (!order) throw new Error('Package order not found or not assigned to you.');
        return order;
    }
}
