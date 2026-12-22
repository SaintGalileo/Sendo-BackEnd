import { supabase } from '../../config/supabase';
import { haversineDistanceKm } from '../../common/utils/geo.util';
import { PaystackService } from '../payments/paystack.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SocketService } from '../notifications/socket.service';
import {
    CreateErrandInput,
    ERRAND_PRICING,
    ErrandVehicleType,
    isErrandAutoTransferEnabled,
} from './errand.types';

const paystackService = new PaystackService();
const notificationsService = new NotificationsService();

export class ErrandService {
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

    private generateDeliveryPin(): string {
        return String(Math.floor(1000 + Math.random() * 9000));
    }

    /**
     * Heuristic check: returns true if resolved bank account looks personal or mismatches store_name.
     */
    private doesAccountNeedOpsReview(storeName: string, resolvedName: string): { flagged: boolean; reason?: string } {
        const cleanStore = storeName.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
        const cleanAcct = resolvedName.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
        if (!cleanAcct) {
            return { flagged: true, reason: 'Empty resolved account name' };
        }

        const businessKeywords = ['supermarket', 'mart', 'store', 'stores', 'pharmacy', 'ltd', 'limited', 'ent', 'enterprise', 'ventures', 'resources', 'global', 'mall', 'kitchen', 'foods', 'bakery', 'plc', 'nig', 'shop'];
        const storeTokens = cleanStore.split(/\s+/).filter((t) => t.length >= 3);
        const hasMatch = storeTokens.some((tok) => cleanAcct.includes(tok));
        const looksCorporate = businessKeywords.some((kw) => cleanAcct.includes(kw));

        if (!hasMatch && !looksCorporate) {
            return {
                flagged: true,
                reason: `Resolved account "${resolvedName}" appears personal or does not match "${storeName}"`,
            };
        }
        if (!hasMatch) {
            return {
                flagged: true,
                reason: `Resolved account "${resolvedName}" does not clearly match store "${storeName}"`,
            };
        }
        return { flagged: false };
    }

    /**
     * Record an append-only ledger entry idempotently and update wallet balance / pending_balance.
     */
    private async applyWalletLedger(input: {
        userId: string;
        errandOrderId?: string;
        errandStopId?: string;
        entryType: 'debit' | 'credit' | 'hold' | 'release' | 'payout' | 'refund';
        balanceBucket: 'available' | 'pending';
        amount: number;
        deltaAvailable?: number;
        deltaPending?: number;
        idempotencyKey: string;
        description: string;
        unlockAt?: string | null;
        metadata?: Record<string, any>;
    }): Promise<boolean> {
        const { data: existing } = await supabase
            .from('errand_wallet_ledger')
            .select('id')
            .eq('idempotency_key', input.idempotencyKey)
            .maybeSingle();

        if (existing) {
            return false; // Already processed idempotently
        }

        // Ensure wallet row exists
        let { data: wallet } = await supabase
            .from('wallets')
            .select('id, balance, pending_balance')
            .eq('user_id', input.userId)
            .maybeSingle();

        if (!wallet) {
            const { data: created, error: createErr } = await supabase
                .from('wallets')
                .insert([{ user_id: input.userId, balance: 0, pending_balance: 0 }])
                .select('id, balance, pending_balance')
                .single();
            if (createErr || !created) {
                throw new Error(createErr?.message || 'Failed to initialize wallet');
            }
            wallet = created;
        }

        const currentAvailable = Number(wallet.balance || 0);
        const currentPending = Number(wallet.pending_balance || 0);
        const nextAvailable = currentAvailable + (input.deltaAvailable || 0);
        const nextPending = Math.max(0, currentPending + (input.deltaPending || 0));

        if (nextAvailable < 0) {
            throw new Error('Insufficient Sendo Wallet balance');
        }

        const { error: ledgerErr } = await supabase.from('errand_wallet_ledger').insert([
            {
                user_id: input.userId,
                errand_order_id: input.errandOrderId || null,
                errand_stop_id: input.errandStopId || null,
                entry_type: input.entryType,
                balance_bucket: input.balanceBucket,
                amount: input.amount,
                idempotency_key: input.idempotencyKey,
                description: input.description,
                unlock_at: input.unlockAt || null,
                metadata: input.metadata || {},
            },
        ]);

        if (ledgerErr) {
            if (ledgerErr.code === '23505') return false; // Race-safe idempotency
            throw new Error(ledgerErr.message);
        }

        const { error: walletErr } = await supabase
            .from('wallets')
            .update({ balance: nextAvailable, pending_balance: nextPending })
            .eq('id', wallet.id);

        if (walletErr) {
            throw new Error(walletErr.message);
        }

        return true;
    }

    async getVerifiedStores(city?: string) {
        let query = supabase
            .from('verified_stores')
            .select('id, name, city, address, category, active')
            .eq('active', true)
            .order('name', { ascending: true });

        if (city && city.trim()) {
            query = query.ilike('city', `%${city.trim()}%`);
        }

        const { data, error } = await query;
        if (error) throw new Error(error.message);
        return data || [];
    }

    calculateQuote(
        vehicleType: ErrandVehicleType,
        stopsCount: number,
        coords?: {
            deliveryLat?: number;
            deliveryLng?: number;
            stops?: Array<{ lat?: number; lng?: number }>;
        },
    ) {
        const count = Math.max(1, Math.floor(Number(stopsCount) || 1));
        const feePerStop =
            vehicleType === 'car' ? ERRAND_PRICING.CAR_FEE_PER_STOP : ERRAND_PRICING.BIKE_FEE_PER_STOP;
        const errandFee = feePerStop * count;
        const baseDelivery =
            vehicleType === 'car'
                ? ERRAND_PRICING.BASE_DELIVERY_FEE_CAR
                : ERRAND_PRICING.BASE_DELIVERY_FEE_BIKE;

        let totalDistanceKm = 0;
        const hasDeliveryCoords =
            typeof coords?.deliveryLat === 'number' &&
            typeof coords?.deliveryLng === 'number' &&
            Number.isFinite(coords.deliveryLat) &&
            Number.isFinite(coords.deliveryLng);

        if (hasDeliveryCoords) {
            const validStopCoords = (coords?.stops || []).filter(
                (s) => typeof s?.lat === 'number' && typeof s?.lng === 'number',
            ) as Array<{ lat: number; lng: number }>;

            if (validStopCoords.length > 0) {
                for (let i = 0; i < validStopCoords.length - 1; i++) {
                    totalDistanceKm += haversineDistanceKm(validStopCoords[i], validStopCoords[i + 1]);
                }
                const lastStop = validStopCoords[validStopCoords.length - 1];
                totalDistanceKm += haversineDistanceKm(lastStop, {
                    lat: coords!.deliveryLat!,
                    lng: coords!.deliveryLng!,
                });
            } else {
                // Default 2.5 km leg when stop coordinates aren't geocoded yet
                totalDistanceKm = 2.5 * count;
            }
        }

        const roundedDistanceKm = Math.round(totalDistanceKm * 10) / 10;
        const perKmRate = vehicleType === 'car' ? 150 : 100;
        const distanceFee = Math.round(roundedDistanceKm * perKmRate);
        const extraStopsFee = Math.max(0, count - 1) * ERRAND_PRICING.EXTRA_STOP_DELIVERY_FEE;
        const deliveryFee = baseDelivery + distanceFee + extraStopsFee;
        const courierDeliveryCut = Math.round(deliveryFee * ERRAND_PRICING.COURIER_DELIVERY_CUT_RATE);
        const upfrontTotal = errandFee + deliveryFee;

        return {
            vehicleType,
            stopsCount: count,
            distanceKm: roundedDistanceKm,
            errandFee,
            deliveryFee,
            courierDeliveryCut,
            upfrontTotal,
            serviceFeeRate: ERRAND_PRICING.SERVICE_FEE_RATE,
            serviceFeeCap: ERRAND_PRICING.SERVICE_FEE_CAP,
        };
    }

    async createErrand(customerId: string, input: CreateErrandInput) {
        if (!Array.isArray(input.stops) || input.stops.length === 0) {
            throw new Error('At least one store stop is required.');
        }
        if (!input.deliveryAddress || !input.deliveryAddress.trim()) {
            throw new Error('Delivery address is required.');
        }

        const quote = this.calculateQuote(input.vehicleType, input.stops.length, {
            deliveryLat: input.deliveryLat,
            deliveryLng: input.deliveryLng,
            stops: input.stops.map((s) => ({ lat: s.storeLat, lng: s.storeLng })),
        });
        const deliveryPin = this.generateDeliveryPin();

        const { data: order, error: orderErr } = await supabase
            .from('errand_orders')
            .insert([
                {
                    customer_id: customerId,
                    vehicle_type: input.vehicleType,
                    stops_count: quote.stopsCount,
                    errand_fee: quote.errandFee,
                    delivery_fee: quote.deliveryFee,
                    courier_delivery_cut: quote.courierDeliveryCut,
                    status: 'DRAFT',
                    delivery_pin: deliveryPin,
                    delivery_address: input.deliveryAddress.trim(),
                    delivery_lat: input.deliveryLat ?? null,
                    delivery_lng: input.deliveryLng ?? null,
                    notes: input.notes?.trim() || null,
                },
            ])
            .select()
            .single();

        if (orderErr || !order) {
            throw new Error(orderErr?.message || 'Failed to create errand order');
        }

        // Fetch any referenced verified_stores
        const storeIds = input.stops.map((s) => s.storeId).filter(Boolean) as string[];
        let storeMap = new Map<string, any>();
        if (storeIds.length > 0) {
            const { data: verified } = await supabase
                .from('verified_stores')
                .select('*')
                .in('id', storeIds);
            (verified || []).forEach((st: any) => storeMap.set(st.id, st));
        }

        const stopRows = input.stops.map((stop, idx) => {
            const verified = stop.storeId ? storeMap.get(stop.storeId) : null;
            return {
                errand_order_id: order.id,
                stop_index: idx,
                store_id: verified ? verified.id : null,
                store_name: verified ? verified.name : stop.storeName.trim(),
                store_address: verified ? verified.address : stop.storeAddress?.trim() || null,
                shopping_list: Array.isArray(stop.shoppingList) ? stop.shoppingList : [],
                bank_code: verified ? verified.bank_code : null,
                bank_name: verified ? verified.bank_name : null,
                account_number: verified ? verified.account_number : null,
                resolved_account_name: verified ? verified.account_name : null,
                paystack_recipient_code: verified ? verified.paystack_recipient_code : null,
                status: 'PENDING',
            };
        });

        const { data: stops, error: stopsErr } = await supabase
            .from('errand_stops')
            .insert(stopRows)
            .select();

        if (stopsErr) {
            throw new Error(stopsErr.message);
        }

        const feesRef = `ERRAND_FEES_${order.id}`;

        if (input.paymentMethod === 'wallet') {
            await this.applyWalletLedger({
                userId: customerId,
                errandOrderId: order.id,
                entryType: 'debit',
                balanceBucket: 'available',
                amount: quote.upfrontTotal,
                deltaAvailable: -quote.upfrontTotal,
                idempotencyKey: `errand_fees_wallet_${order.id}`,
                description: `SENDO Errand upfront fees (${quote.stopsCount} stop${quote.stopsCount > 1 ? 's' : ''})`,
            });

            const updatedOrder = await this.markFeesPaid(order.id, feesRef);
            return {
                order: { ...updatedOrder, stops },
                paymentMethod: 'wallet',
                paid: true,
            };
        }

        // Paystack checkout initialization
        const { data: user } = await supabase
            .from('users')
            .select('email')
            .eq('id', customerId)
            .single();

        const email = user?.email || `errand-${customerId.slice(0, 8)}@sendo.express`;
        const init = await paystackService.initializeTransaction({
            email,
            amountNaira: quote.upfrontTotal,
            reference: feesRef,
            metadata: {
                errand_order_id: order.id,
                payment_type: 'errand_fees',
                customer_id: customerId,
            },
        });

        await supabase
            .from('errand_orders')
            .update({ fees_payment_ref: feesRef })
            .eq('id', order.id);

        return {
            order: { ...order, stops, fees_payment_ref: feesRef },
            paymentMethod: 'paystack',
            paid: false,
            authorizationUrl: init.authorization_url,
            reference: init.reference,
        };
    }

    async markFeesPaid(orderId: string, reference: string) {
        const { data: existing } = await supabase
            .from('errand_orders')
            .select('*')
            .eq('id', orderId)
            .single();

        if (!existing) throw new Error('Errand order not found');
        if (existing.status !== 'DRAFT') {
            return existing; // Already processed
        }

        const { data: updated, error } = await supabase
            .from('errand_orders')
            .update({
                status: 'FEES_PAID',
                fees_payment_ref: reference,
                updated_at: new Date().toISOString(),
            })
            .eq('id', orderId)
            .eq('status', 'DRAFT')
            .select()
            .single();

        if (error) throw new Error(error.message);

        await this.broadcastErrandToCouriers(updated);
        this.emitSocket(existing.customer_id, 'errand_updated', { orderId, status: 'FEES_PAID' });
        return updated;
    }

    async confirmFeesPaymentByReference(reference: string) {
        const orderId = reference.replace('ERRAND_FEES_', '');
        const verified = await paystackService.verifyTransaction(reference);
        if (!verified.paid) {
            throw new Error('Paystack payment is not confirmed yet.');
        }
        return await this.markFeesPaid(orderId, reference);
    }

    private async broadcastErrandToCouriers(order: any) {
        try {
            SocketService.getInstance().emitToAvailableDrivers('new_errand_job', {
                orderId: order.id,
                vehicleType: order.vehicle_type,
                stopsCount: order.stops_count,
                errandFee: order.errand_fee,
                courierDeliveryCut: order.courier_delivery_cut,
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
            this.emitSocket(c.user_id, 'new_errand_job', {
                orderId: order.id,
                vehicleType: order.vehicle_type,
                stopsCount: order.stops_count,
                errandFee: order.errand_fee,
                courierDeliveryCut: order.courier_delivery_cut,
            });
            await this.notifyUser(
                c.user_id,
                'New SENDO Errand Available',
                `${order.stops_count} stop(s) • Earn ₦${(Number(order.errand_fee) + Number(order.courier_delivery_cut)).toLocaleString()}`,
                { type: 'new_errand', errandOrderId: order.id },
            );
        }
    }

    async getCustomerErrands(customerId: string) {
        const { data, error } = await supabase
            .from('errand_orders')
            .select('*, stops:errand_stops(*)')
            .eq('customer_id', customerId)
            .order('created_at', { ascending: false });

        if (error) throw new Error(error.message);
        return data || [];
    }

    async getErrandDetails(orderId: string, viewerRole: 'customer' | 'courier' | 'admin') {
        const { data, error } = await supabase
            .from('errand_orders')
            .select('*, stops:errand_stops(*)')
            .eq('id', orderId)
            .single();

        if (error || !data) throw new Error('Errand order not found');

        const stops = (data.stops || []).sort((a: any, b: any) => a.stop_index - b.stop_index);

        // Customer must never see store bank details
        const sanitizedStops =
            viewerRole === 'customer'
                ? stops.map(({ bank_code, bank_name, account_number, resolved_account_name, paystack_recipient_code, paystack_transfer_ref, ...rest }: any) => rest)
                : stops;

        return {
            ...data,
            // Hide delivery_pin from courier until delivered
            delivery_pin: viewerRole === 'courier' && data.status !== 'DELIVERED' && data.status !== 'SETTLED' ? undefined : data.delivery_pin,
            stops: sanitizedStops,
        };
    }

    async getAvailableErrandsForCourier(courierUserId: string) {
        const { data: courier } = await supabase
            .from('couriers')
            .select('id, vehicle_type, is_online')
            .eq('user_id', courierUserId)
            .maybeSingle();

        if (!courier?.is_online) return [];

        const { data, error } = await supabase
            .from('errand_orders')
            .select('*, stops:errand_stops(id, stop_index, store_name, store_address, shopping_list, status)')
            .eq('status', 'FEES_PAID')
            .order('created_at', { ascending: false });

        if (error) throw new Error(error.message);
        const cVeh = String(courier?.vehicle_type || '').trim().toLowerCase();
        return (data || []).filter((o: any) => {
            const oVeh = String(o.vehicle_type || 'bike').toLowerCase();
            if (!cVeh) return true;
            if (oVeh === 'car') return cVeh === 'car';
            return cVeh === 'bike' || cVeh === 'bicycle' || cVeh === 'motorcycle';
        });
    }

    async getCourierActiveErrands(courierUserId: string) {
        const { data: courier } = await supabase
            .from('couriers')
            .select('id')
            .eq('user_id', courierUserId)
            .single();

        if (!courier) return [];

        const { data, error } = await supabase
            .from('errand_orders')
            .select('*, stops:errand_stops(*)')
            .eq('courier_id', courier.id)
            .in('status', ['COURIER_ASSIGNED', 'AT_STORE', 'BILL_SUBMITTED', 'BASKET_PAID', 'STORE_PAID', 'IN_TRANSIT'])
            .order('created_at', { ascending: false });

        if (error) throw new Error(error.message);
        return data || [];
    }

    async acceptErrand(courierUserId: string, orderId: string) {
        const { data: courier } = await supabase
            .from('couriers')
            .select('id')
            .eq('user_id', courierUserId)
            .single();

        if (!courier) throw new Error('Courier profile not found');

        const { data: updated, error } = await supabase
            .from('errand_orders')
            .update({
                courier_id: courier.id,
                status: 'COURIER_ASSIGNED',
                accepted_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
            })
            .eq('id', orderId)
            .eq('status', 'FEES_PAID')
            .select('*, stops:errand_stops(*)')
            .single();

        if (error || !updated) {
            throw new Error('This errand is no longer available.');
        }

        await this.notifyUser(
            updated.customer_id,
            'Courier Assigned',
            'Your courier is heading to the first store.',
            { type: 'errand_accepted', errandOrderId: orderId },
        );
        this.emitSocket(updated.customer_id, 'errand_updated', { orderId, status: 'COURIER_ASSIGNED' });
        return updated;
    }

    async markAtStop(courierUserId: string, orderId: string, stopId: string) {
        await this.assertCourierOwnsOrder(courierUserId, orderId);

        const now = new Date().toISOString();
        await supabase
            .from('errand_stops')
            .update({ status: 'AT_STORE', updated_at: now })
            .eq('id', stopId)
            .eq('errand_order_id', orderId);

        const { data: order } = await supabase
            .from('errand_orders')
            .update({ status: 'AT_STORE', updated_at: now })
            .eq('id', orderId)
            .select()
            .single();

        if (order) {
            this.emitSocket(order.customer_id, 'errand_updated', { orderId, stopId, status: 'AT_STORE' });
        }
        return order;
    }

    async submitStopBill(
        courierUserId: string,
        orderId: string,
        stopId: string,
        input: {
            stopAmount: number;
            billPhotoUrl: string;
            bankCode?: string;
            bankName?: string;
            accountNumber?: string;
        },
    ) {
        const order = await this.assertCourierOwnsOrder(courierUserId, orderId);
        const stopAmount = Math.round(Number(input.stopAmount));
        if (!Number.isFinite(stopAmount) || stopAmount <= 0) {
            throw new Error('Valid stop amount is required.');
        }
        if (!input.billPhotoUrl) {
            throw new Error('Live camera photo of the printed bill is required.');
        }

        const { data: stop, error: stopErr } = await supabase
            .from('errand_stops')
            .select('*')
            .eq('id', stopId)
            .eq('errand_order_id', orderId)
            .single();

        if (stopErr || !stop) throw new Error('Errand stop not found');

        const serviceFee = Math.min(
            Math.round(stopAmount * ERRAND_PRICING.SERVICE_FEE_RATE),
            ERRAND_PRICING.SERVICE_FEE_CAP,
        );

        let bankCode = stop.bank_code;
        let bankName = stop.bank_name;
        let accountNumber = stop.account_number;
        let resolvedAccountName = stop.resolved_account_name;
        let requiresOpsApproval = false;
        let opsFlagReason: string | null = null;

        if (!stop.store_id) {
            // Unlisted store: courier provides bank details and Paystack resolves account name
            if (!input.bankCode || !input.accountNumber) {
                throw new Error('Store bank code and account number are required for unlisted stores.');
            }
            const resolved = await paystackService.resolveBankAccount(input.accountNumber, input.bankCode);
            bankCode = input.bankCode;
            bankName = input.bankName || null;
            accountNumber = resolved.accountNumber;
            resolvedAccountName = resolved.accountName;

            const review = this.doesAccountNeedOpsReview(stop.store_name, resolved.accountName);
            if (review.flagged) {
                requiresOpsApproval = true;
                opsFlagReason = review.reason || 'Account name verification required';
            }
        }

        const now = new Date().toISOString();
        const nextStopStatus = requiresOpsApproval ? 'AT_STORE' : 'BILL_SUBMITTED';

        const { data: updatedStop, error: updErr } = await supabase
            .from('errand_stops')
            .update({
                stop_amount: stopAmount,
                service_fee: serviceFee,
                bill_photo_url: input.billPhotoUrl,
                bank_code: bankCode,
                bank_name: bankName,
                account_number: accountNumber,
                resolved_account_name: resolvedAccountName,
                requires_ops_approval: requiresOpsApproval,
                ops_account_approved: !requiresOpsApproval,
                ops_flag_reason: opsFlagReason,
                status: nextStopStatus,
                bill_submitted_at: requiresOpsApproval ? null : now,
                updated_at: now,
            })
            .eq('id', stopId)
            .select()
            .single();

        if (updErr) throw new Error(updErr.message);

        if (!requiresOpsApproval) {
            await supabase
                .from('errand_orders')
                .update({
                    status: 'BILL_SUBMITTED',
                    basket_amount: Number(order.basket_amount || 0) + stopAmount,
                    service_fee: Number(order.service_fee || 0) + serviceFee,
                    updated_at: now,
                })
                .eq('id', orderId);

            await this.notifyUser(
                order.customer_id,
                'Bill Ready — Pay Now (10 min)',
                `${stop.store_name}: ₦${stopAmount.toLocaleString()} + ₦${serviceFee.toLocaleString()} service fee. Review bill photo & pay.`,
                { type: 'errand_bill_submitted', errandOrderId: orderId, stopId },
            );
            this.emitSocket(order.customer_id, 'errand_bill_submitted', {
                orderId,
                stopId,
                stopAmount,
                serviceFee,
            });
        }

        return {
            stop: updatedStop,
            requiresOpsApproval,
            opsFlagReason,
        };
    }

    async approveUnlistedStopAccount(stopId: string) {
        const { data: stop } = await supabase
            .from('errand_stops')
            .select('*, order:errand_orders(*)')
            .eq('id', stopId)
            .single();

        if (!stop) throw new Error('Errand stop not found');

        const now = new Date().toISOString();
        const { data: updatedStop, error } = await supabase
            .from('errand_stops')
            .update({
                requires_ops_approval: false,
                ops_account_approved: true,
                status: 'BILL_SUBMITTED',
                bill_submitted_at: now,
                updated_at: now,
            })
            .eq('id', stopId)
            .select()
            .single();

        if (error) throw new Error(error.message);

        const order = stop.order;
        if (order) {
            await supabase
                .from('errand_orders')
                .update({
                    status: 'BILL_SUBMITTED',
                    basket_amount: Number(order.basket_amount || 0) + Number(stop.stop_amount || 0),
                    service_fee: Number(order.service_fee || 0) + Number(stop.service_fee || 0),
                    updated_at: now,
                })
                .eq('id', order.id);

            await this.notifyUser(
                order.customer_id,
                'Bill Ready — Pay Now (10 min)',
                `${stop.store_name}: ₦${Number(stop.stop_amount).toLocaleString()} + ₦${Number(stop.service_fee).toLocaleString()} service fee.`,
                { type: 'errand_bill_submitted', errandOrderId: order.id, stopId },
            );
            this.emitSocket(order.customer_id, 'errand_bill_submitted', { orderId: order.id, stopId });
        }

        return updatedStop;
    }

    async payStopBasket(
        customerId: string,
        orderId: string,
        stopId: string,
        paymentMethod: 'wallet' | 'paystack',
    ) {
        const { data: stop, error } = await supabase
            .from('errand_stops')
            .select('*, order:errand_orders(*)')
            .eq('id', stopId)
            .eq('errand_order_id', orderId)
            .single();

        if (error || !stop || !stop.order) throw new Error('Errand stop not found');
        if (stop.order.customer_id !== customerId) throw new Error('Unauthorized');
        if (stop.status !== 'BILL_SUBMITTED') {
            throw new Error(`Stop cannot be paid in status ${stop.status}`);
        }

        const total = Number(stop.stop_amount) + Number(stop.service_fee);
        const ref = `ERRAND_BASKET_${stop.id}`;

        if (paymentMethod === 'wallet') {
            await this.applyWalletLedger({
                userId: customerId,
                errandOrderId: orderId,
                errandStopId: stopId,
                entryType: 'debit',
                balanceBucket: 'available',
                amount: total,
                deltaAvailable: -total,
                idempotencyKey: `errand_basket_wallet_${stopId}`,
                description: `SENDO Errand basket for ${stop.store_name}`,
            });

            const updatedStop = await this.markStopBasketPaid(stopId, ref);
            return { paid: true, stop: updatedStop };
        }

        const { data: user } = await supabase
            .from('users')
            .select('email')
            .eq('id', customerId)
            .single();

        const init = await paystackService.initializeTransaction({
            email: user?.email || `errand-${customerId.slice(0, 8)}@sendo.express`,
            amountNaira: total,
            reference: ref,
            metadata: {
                errand_order_id: orderId,
                errand_stop_id: stopId,
                payment_type: 'errand_basket',
                customer_id: customerId,
            },
        });

        await supabase
            .from('errand_stops')
            .update({ basket_payment_ref: ref })
            .eq('id', stopId);

        return {
            paid: false,
            authorizationUrl: init.authorization_url,
            reference: init.reference,
        };
    }

    async confirmBasketPaymentByReference(reference: string) {
        const stopId = reference.replace('ERRAND_BASKET_', '');
        const verified = await paystackService.verifyTransaction(reference);
        if (!verified.paid) throw new Error('Basket payment not confirmed yet.');
        return await this.markStopBasketPaid(stopId, reference);
    }

    async markStopBasketPaid(stopId: string, reference: string) {
        const { data: stop } = await supabase
            .from('errand_stops')
            .select('*, order:errand_orders(*)')
            .eq('id', stopId)
            .single();

        if (!stop) throw new Error('Stop not found');
        if (['BASKET_PAID', 'STORE_PAID', 'RECEIPT_UPLOADED'].includes(stop.status)) {
            return stop;
        }

        const now = new Date().toISOString();
        const { data: updatedStop, error } = await supabase
            .from('errand_stops')
            .update({
                status: 'BASKET_PAID',
                basket_payment_ref: reference,
                basket_paid_at: now,
                updated_at: now,
            })
            .eq('id', stopId)
            .eq('status', 'BILL_SUBMITTED')
            .select()
            .single();

        if (error || !updatedStop) return stop;

        await supabase
            .from('errand_orders')
            .update({
                status: 'BASKET_PAID',
                basket_payment_ref: reference,
                updated_at: now,
            })
            .eq('id', stop.errand_order_id);

        this.emitSocket(stop.order.customer_id, 'errand_updated', {
            orderId: stop.errand_order_id,
            stopId,
            status: 'BASKET_PAID',
        });

        await this.triggerStorePayout(stopId);
        return updatedStop;
    }

    /**
     * Phase 1: Queue for Ops manual payout (Moniepoint/OPay) -> Mark Store Paid.
     * Phase 2 (when ERRAND_AUTO_TRANSFER_ENABLED=true): Automated Paystack POST /transfer.
     */
    async triggerStorePayout(stopId: string) {
        const { data: stop } = await supabase
            .from('errand_stops')
            .select('*')
            .eq('id', stopId)
            .single();

        if (!stop) return;

        if (!isErrandAutoTransferEnabled()) {
            await supabase
                .from('errand_stops')
                .update({ transfer_status: 'ops_queued', updated_at: new Date().toISOString() })
                .eq('id', stopId);
            console.log(
                `[ERRAND_OPS_PAYOUT] Stop=${stopId} Store="${stop.store_name}" Bank=${stop.bank_name || stop.bank_code} Acct=${stop.account_number} (${stop.resolved_account_name}) Amount=₦${stop.stop_amount}`,
            );
            return;
        }

        // Phase 2: Automated Paystack Transfer
        let recipientCode = stop.paystack_recipient_code;
        if (!recipientCode) {
            if (!stop.bank_code || !stop.account_number || !stop.resolved_account_name) {
                throw new Error('Store bank details incomplete for Paystack transfer.');
            }
            const recipient = await paystackService.createTransferRecipient({
                name: stop.resolved_account_name,
                accountNumber: stop.account_number,
                bankCode: stop.bank_code,
            });
            recipientCode = recipient.recipientCode;
            await supabase
                .from('errand_stops')
                .update({ paystack_recipient_code: recipientCode })
                .eq('id', stopId);

            if (stop.store_id) {
                await supabase
                    .from('verified_stores')
                    .update({ paystack_recipient_code: recipientCode })
                    .eq('id', stop.store_id);
            }
        }

        const transferRef = `errand_stop_${stopId}_v1`;
        await supabase
            .from('errand_stops')
            .update({
                paystack_transfer_ref: transferRef,
                transfer_status: 'processing',
            })
            .eq('id', stopId);

        await paystackService.initiateTransfer({
            amountNaira: Number(stop.stop_amount),
            recipientCode,
            reference: transferRef,
            reason: `SENDO Errand payout for ${stop.store_name}`,
        });
    }

    async markStorePaidManual(stopId: string, externalRef?: string) {
        return await this.markStopStorePaid(stopId, externalRef || `ops_manual_${stopId}`);
    }

    async handleTransferWebhook(event: string, data: any) {
        const ref = String(data?.reference || '');
        if (!ref.startsWith('errand_stop_')) return false;

        const { data: stop } = await supabase
            .from('errand_stops')
            .select('*')
            .eq('paystack_transfer_ref', ref)
            .maybeSingle();

        if (!stop) return false;

        if (event === 'transfer.success') {
            await this.markStopStorePaid(stop.id, ref);
        } else if (event === 'transfer.failed' || event === 'transfer.reversed') {
            const nextTransferStatus = event === 'transfer.reversed' ? 'reversed' : 'failed';
            await supabase
                .from('errand_stops')
                .update({ transfer_status: nextTransferStatus, updated_at: new Date().toISOString() })
                .eq('id', stop.id);
            console.error(
                `[ERRAND_TRANSFER_ALERT] ${event} for stop=${stop.id} store="${stop.store_name}" amount=₦${stop.stop_amount}. Manual ops verification required — DO NOT auto-retry.`,
            );
        }
        return true;
    }

    private async markStopStorePaid(stopId: string, transferRef: string) {
        const { data: stop } = await supabase
            .from('errand_stops')
            .select('*, order:errand_orders(*, courier:couriers(user_id))')
            .eq('id', stopId)
            .single();

        if (!stop) throw new Error('Stop not found');
        if (['STORE_PAID', 'RECEIPT_UPLOADED'].includes(stop.status)) return stop;

        const now = new Date().toISOString();
        const { data: updatedStop, error } = await supabase
            .from('errand_stops')
            .update({
                status: 'STORE_PAID',
                transfer_status: 'success',
                paystack_transfer_ref: stop.paystack_transfer_ref || transferRef,
                store_paid_at: now,
                updated_at: now,
            })
            .eq('id', stopId)
            .select()
            .single();

        if (error) throw new Error(error.message);

        await supabase
            .from('errand_orders')
            .update({ status: 'STORE_PAID', updated_at: now })
            .eq('id', stop.errand_order_id);

        const courierUserId = stop.order?.courier?.user_id;
        if (courierUserId) {
            await this.notifyUser(
                courierUserId,
                'Store Paid — Collect Receipt',
                `Store ${stop.store_name} has been paid ₦${Number(stop.stop_amount).toLocaleString()}. Snap the final receipt.`,
                { type: 'errand_store_paid', errandOrderId: stop.errand_order_id, stopId },
            );
            this.emitSocket(courierUserId, 'errand_store_paid', {
                orderId: stop.errand_order_id,
                stopId,
            });
        }
        this.emitSocket(stop.order.customer_id, 'errand_updated', {
            orderId: stop.errand_order_id,
            stopId,
            status: 'STORE_PAID',
        });

        return updatedStop;
    }

    async uploadFinalReceipt(courierUserId: string, orderId: string, stopId: string, receiptPhotoUrl: string) {
        await this.assertCourierOwnsOrder(courierUserId, orderId);
        if (!receiptPhotoUrl) throw new Error('Final receipt photo is required.');

        const { data: updatedStop, error } = await supabase
            .from('errand_stops')
            .update({
                final_receipt_photo_url: receiptPhotoUrl,
                status: 'RECEIPT_UPLOADED',
                updated_at: new Date().toISOString(),
            })
            .eq('id', stopId)
            .eq('errand_order_id', orderId)
            .select()
            .single();

        if (error) throw new Error(error.message);
        return updatedStop;
    }

    async startDelivery(courierUserId: string, orderId: string) {
        const order = await this.assertCourierOwnsOrder(courierUserId, orderId);
        const { data: stops } = await supabase
            .from('errand_stops')
            .select('status')
            .eq('errand_order_id', orderId);

        const incomplete = (stops || []).some((s: any) => s.status !== 'RECEIPT_UPLOADED');
        if (incomplete) {
            throw new Error('All store stops must be paid and have their final receipt uploaded before starting delivery.');
        }

        const { data: updated, error } = await supabase
            .from('errand_orders')
            .update({ status: 'IN_TRANSIT', updated_at: new Date().toISOString() })
            .eq('id', orderId)
            .select()
            .single();

        if (error) throw new Error(error.message);

        await this.notifyUser(
            order.customer_id,
            'Courier On The Way',
            `Your errand items are in transit. Delivery PIN: ${order.delivery_pin}`,
            { type: 'errand_in_transit', errandOrderId: orderId },
        );
        this.emitSocket(order.customer_id, 'errand_updated', { orderId, status: 'IN_TRANSIT' });
        return updated;
    }

    async confirmDeliveryPin(courierUserId: string, orderId: string, pin: string) {
        const order = await this.assertCourierOwnsOrder(courierUserId, orderId);
        if (order.status !== 'IN_TRANSIT') {
            throw new Error('Order must be IN_TRANSIT before confirming delivery.');
        }
        if (String(pin).trim() !== String(order.delivery_pin).trim()) {
            throw new Error('Invalid 4-digit delivery PIN.');
        }

        const now = new Date();
        const unlockAt = new Date(
            now.getTime() + ERRAND_PRICING.COURIER_SETTLEMENT_HOLD_HOURS * 60 * 60 * 1000,
        ).toISOString();

        const { data: updated, error } = await supabase
            .from('errand_orders')
            .update({
                status: 'DELIVERED',
                delivered_at: now.toISOString(),
                unlock_at: unlockAt,
                updated_at: now.toISOString(),
            })
            .eq('id', orderId)
            .eq('status', 'IN_TRANSIT')
            .select()
            .single();

        if (error || !updated) throw new Error('Failed to mark errand delivered');

        const courierPayout = Number(order.errand_fee) + Number(order.courier_delivery_cut);
        await this.applyWalletLedger({
            userId: courierUserId,
            errandOrderId: orderId,
            entryType: 'hold',
            balanceBucket: 'pending',
            amount: courierPayout,
            deltaPending: courierPayout,
            idempotencyKey: `errand_pending_${orderId}`,
            description: `Pending errand payout (24h hold) for #${orderId.slice(0, 8)}`,
            unlockAt,
        });

        await this.notifyUser(
            order.customer_id,
            'Errand Delivered',
            'Your errand has been delivered. Thank you for using SENDO!',
            { type: 'errand_delivered', errandOrderId: orderId },
        );
        this.emitSocket(order.customer_id, 'errand_updated', { orderId, status: 'DELIVERED' });
        return updated;
    }

    /**
     * 5-min reminder & 10-min auto-cancel for BILL_SUBMITTED stops.
     */
    async processUnpaidBillTimers() {
        const now = Date.now();
        const { data: openStops } = await supabase
            .from('errand_stops')
            .select('*, order:errand_orders(*, courier:couriers(user_id))')
            .eq('status', 'BILL_SUBMITTED')
            .not('bill_submitted_at', 'is', null);

        for (const stop of openStops || []) {
            const submittedMs = new Date(stop.bill_submitted_at).getTime();
            const elapsedMinutes = (now - submittedMs) / 60000;
            const courierUserId = stop.order?.courier?.user_id;

            if (elapsedMinutes >= ERRAND_PRICING.UNPAID_BILL_CANCEL_MINUTES) {
                const { data: cancelledOrder } = await supabase
                    .from('errand_orders')
                    .update({
                        status: 'CANCELLED_UNPAID_BILL',
                        cancelled_at: new Date().toISOString(),
                        updated_at: new Date().toISOString(),
                    })
                    .eq('id', stop.errand_order_id)
                    .eq('status', 'BILL_SUBMITTED')
                    .select()
                    .single();

                if (!cancelledOrder) continue;

                await supabase
                    .from('errand_stops')
                    .update({ status: 'CANCELLED', updated_at: new Date().toISOString() })
                    .eq('id', stop.id);

                // Pay courier 100% of errand_fee immediately
                const compAmount = Math.round(
                    Number(cancelledOrder.errand_fee) * ERRAND_PRICING.UNPAID_BILL_COURIER_COMPENSATION_RATE,
                );
                if (courierUserId && compAmount > 0) {
                    await this.applyWalletLedger({
                        userId: courierUserId,
                        errandOrderId: cancelledOrder.id,
                        entryType: 'credit',
                        balanceBucket: 'available',
                        amount: compAmount,
                        deltaAvailable: compAmount,
                        idempotencyKey: `errand_cancel_comp_${cancelledOrder.id}`,
                        description: `100% Errand Fee compensation (10m unpaid bill) #${cancelledOrder.id.slice(0, 8)}`,
                    });
                    await this.notifyUser(
                        courierUserId,
                        'Errand Cancelled (Unpaid Bill)',
                        `Customer did not pay within 10 mins. Leave items at the store. ₦${compAmount.toLocaleString()} credited to your wallet.`,
                        { type: 'errand_cancelled_comp', errandOrderId: cancelledOrder.id },
                    );
                }

                // Refund only unused delivery_fee to customer's Sendo Wallet
                const refundAmount = Number(cancelledOrder.delivery_fee || 0);
                if (refundAmount > 0) {
                    await this.applyWalletLedger({
                        userId: cancelledOrder.customer_id,
                        errandOrderId: cancelledOrder.id,
                        entryType: 'refund',
                        balanceBucket: 'available',
                        amount: refundAmount,
                        deltaAvailable: refundAmount,
                        idempotencyKey: `errand_cancel_refund_${cancelledOrder.id}`,
                        description: `Delivery fee refund (10m unpaid bill) #${cancelledOrder.id.slice(0, 8)}`,
                    });
                }

                this.emitSocket(cancelledOrder.customer_id, 'errand_updated', {
                    orderId: cancelledOrder.id,
                    status: 'CANCELLED_UNPAID_BILL',
                });
            } else if (
                elapsedMinutes >= ERRAND_PRICING.UNPAID_BILL_REMINDER_MINUTES &&
                !stop.reminder_sent_at &&
                courierUserId
            ) {
                await supabase
                    .from('errand_stops')
                    .update({ reminder_sent_at: new Date().toISOString() })
                    .eq('id', stop.id);

                await this.notifyUser(
                    courierUserId,
                    'Call Customer — 5 Mins Elapsed',
                    `Customer hasn't paid the bill for ${stop.store_name} yet. Please call them before the 10-minute timeout.`,
                    { type: 'errand_bill_reminder', errandOrderId: stop.errand_order_id, stopId: stop.id },
                );
            }
        }
    }

    /**
     * Hourly settlement: move DELIVERED orders past 24h unlock_at with no open dispute to SETTLED.
     */
    async settleMatureDeliveries() {
        const now = new Date().toISOString();
        const { data: readyOrders } = await supabase
            .from('errand_orders')
            .select('*, courier:couriers(user_id)')
            .eq('status', 'DELIVERED')
            .lte('unlock_at', now);

        for (const order of readyOrders || []) {
            const courierUserId = order.courier?.user_id;
            const payout = Number(order.errand_fee) + Number(order.courier_delivery_cut);

            const { data: settled } = await supabase
                .from('errand_orders')
                .update({
                    status: 'SETTLED',
                    settled_at: now,
                    updated_at: now,
                })
                .eq('id', order.id)
                .eq('status', 'DELIVERED')
                .select()
                .single();

            if (!settled || !courierUserId || payout <= 0) continue;

            await this.applyWalletLedger({
                userId: courierUserId,
                errandOrderId: order.id,
                entryType: 'release',
                balanceBucket: 'available',
                amount: payout,
                deltaAvailable: payout,
                deltaPending: -payout,
                idempotencyKey: `errand_settle_${order.id}`,
                description: `Errand payout unlocked after 24h #${order.id.slice(0, 8)}`,
            });

            await this.notifyUser(
                courierUserId,
                'Errand Payout Unlocked',
                `₦${payout.toLocaleString()} is now in your available balance for withdrawal.`,
                { type: 'errand_settled', errandOrderId: order.id },
            );
        }
    }

    async getOpsQueue() {
        const { data: opsPayouts } = await supabase
            .from('errand_stops')
            .select('*, order:errand_orders(id, customer_id, status, delivery_address)')
            .or('transfer_status.eq.ops_queued,requires_ops_approval.eq.true')
            .order('created_at', { ascending: false });

        return opsPayouts || [];
    }

    private async assertCourierOwnsOrder(courierUserId: string, orderId: string) {
        const { data: courier } = await supabase
            .from('couriers')
            .select('id')
            .eq('user_id', courierUserId)
            .single();

        if (!courier) throw new Error('Courier profile not found');

        const { data: order } = await supabase
            .from('errand_orders')
            .select('*')
            .eq('id', orderId)
            .eq('courier_id', courier.id)
            .single();

        if (!order) throw new Error('Errand order not found or not assigned to you.');
        return order;
    }
}
