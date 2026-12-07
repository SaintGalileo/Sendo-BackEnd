import { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { MerchantOnboardingService } from './merchant.service';
import { OrdersService } from '../orders/orders.service';
import { MerchantEarningsService } from './earnings.service';
import { SeerBitService } from '../payments/seerbit.service';
import { OrderStatus } from '../../common/constants/orderStatus';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { sendResponse } from '../../common/utils/response';
import { getPaginationOptions, formatPaginatedResponse } from '../../common/utils/pagination';
import { COMMERCIAL_MERCHANT_TYPES, type MerchantType } from '../admin/moduleMerchantTypes';

import { supabase } from '../../config/supabase';
import { SocketService } from '../notifications/socket.service';
import { NotificationsService } from '../notifications/notifications.service';

const merchantService = new MerchantOnboardingService();
const ordersService = new OrdersService();
const earningsService = new MerchantEarningsService();
const seerbitService = new SeerBitService();
const socketService = SocketService.getInstance();
const notificationsService = new NotificationsService();
const allowedBusinessTypes = COMMERCIAL_MERCHANT_TYPES;

function getMerchantIdFromReq(req: Request): string | undefined {
    if (typeof req.query.merchantId === 'string' && req.query.merchantId.trim() && req.query.merchantId.trim() !== 'undefined' && req.query.merchantId.trim() !== 'null') {
        return req.query.merchantId.trim();
    }
    const headerVal = req.headers['x-merchant-id'] || req.headers['merchant-id'];
    if (typeof headerVal === 'string' && headerVal.trim() && headerVal.trim() !== 'undefined' && headerVal.trim() !== 'null') {
        return headerVal.trim();
    }
    return undefined;
}

export class MerchantController {
    // --- Store Management ---
    async registerStore(req: Request, res: Response) {
        try {
            const {
                userId,
                firstName,
                lastName,
                shopName,
                businessType,
                description,
                contactPhone,
                contactEmail,
                address,
                city,
                state,
                postalCode,
                country,
                latitude,
                longitude,
                logoUri,
                bannerUri,
                openingTime,
                closingTime,
                activeDays,
                offDays,
                isPickupOnly,
                deliveryRadius,
                preparationTime,
                deliveryFee,
                categories
            } = req.body;

            if (
                !userId || !firstName || !lastName || !shopName || !businessType ||
                !description || !contactPhone || !contactEmail || !address ||
                !city || !state || !postalCode || !country || !latitude ||
                !longitude || !logoUri || !openingTime || !closingTime
            ) {
                return sendResponse(
                    res,
                    400,
                    false,
                    'All fields except bannerUri and offDays are required for account completion (openingTime/closingTime required)',
                );
            }

            // Validate categories or businessType
            const resolvedCategories = (categories && Array.isArray(categories) && categories.length > 0)
                ? categories
                : (businessType ? [businessType] : []);

            if (resolvedCategories.length === 0) {
                return sendResponse(res, 400, false, 'At least one category (businessType or categories) is required');
            }
            if (resolvedCategories.length > 10) {
                return sendResponse(res, 400, false, 'A store can have at most 10 categories.');
            }

            const invalidCats = resolvedCategories.filter((c: string) => !allowedBusinessTypes.includes(c as any));
            if (invalidCats.length > 0) {
                return sendResponse(
                    res,
                    400,
                    false,
                    `Invalid categories: ${invalidCats.join(', ')}. Must be one of: ${allowedBusinessTypes.join(', ')}`,
                );
            }

            const result = await merchantService.registerMerchant(
                userId,
                firstName,
                lastName,
                shopName,
                (resolvedCategories[0] || businessType) as MerchantType,
                description,
                contactPhone,
                contactEmail,
                address,
                city,
                state,
                postalCode,
                country,
                latitude,
                longitude,
                logoUri,
                bannerUri,
                openingTime,
                closingTime,
                activeDays,
                offDays,
                isPickupOnly,
                deliveryRadius,
                preparationTime,
                deliveryFee,
                resolvedCategories
            );
            if (!result.success) return sendResponse(res, 500, false, result.message || 'Failed to register store');

            return sendResponse(res, 201, true, 'Store registered successfully', result.data);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // --- Multi-merchant support ---
    // Returns all merchant rows owned by the authenticated user so the client can pick a `merchantId`.
    async listStores(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id as string;
            const result = await merchantService.listMerchantsByUserId(userId);
            if (!result.success) return sendResponse(res, 404, false, result.message || 'Merchants not found');
            return sendResponse(res, 200, true, 'Merchants fetched', result.data);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getStore(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id as string;
            const merchantId = getMerchantIdFromReq(req);
            const result = await merchantService.getMerchantByUserId(userId, merchantId);
            if (!result.success) return sendResponse(res, 404, false, result.message || 'Error fetching store', { code: result.code, merchants: result.merchants });
            return sendResponse(res, 200, true, 'Store fetched', result.data);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async updateStore(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id as string;
            const result = await merchantService.getMerchantByUserId(userId, getMerchantIdFromReq(req));
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const store = await merchantService.updateStore(result.data.id, req.body);
            return sendResponse(res, 200, true, 'Store updated', store);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async updateStatus(req: AuthRequest, res: Response) {
        try {
            // Support multiple field names for flexibility (status, is_online, or online)
            const status = req.body.status !== undefined ? req.body.status :
                req.body.is_online !== undefined ? req.body.is_online :
                    req.body.online;

            if (status === undefined || status === null) {
                return sendResponse(res, 400, false, 'Status is required');
            }

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(userId, getMerchantIdFromReq(req));
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const store = await merchantService.updateStatus(result.data.id, status);
            return sendResponse(res, 200, true, 'Store status updated', store);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    // --- Product / Category Extensions (Adding, Deleting and updating) ---
    async getCategories(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const categories = await merchantService.getCategories(result.data.id);
            return sendResponse(res, 200, true, 'Categories fetched', categories);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getCatalog(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const catalog = await merchantService.getCatalog(result.data.id);
            return sendResponse(res, 200, true, 'Catalog fetched', catalog);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async createCategory(req: AuthRequest, res: Response) {
        try {
            const { name, description } = req.body;
            if (!name) return sendResponse(res, 400, false, 'Category name is required');

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const category = await merchantService.createCategory(result.data.id, name, description);
            return sendResponse(res, 201, true, 'Category created', category);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async deleteCategory(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            const success = await merchantService.deleteCategory(result.data.id, req.params.id as string);
            return sendResponse(res, 200, true, 'Category deleted');
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async updateCategory(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            const category = await merchantService.updateCategory(result.data.id, req.params.id as string, req.body);
            return sendResponse(res, 200, true, 'Category updated', category);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async createProduct(req: AuthRequest, res: Response) {
        try {
            const { name, price, category_id, image_url, description, is_available, stock_quantity, track_stock, sizes, colors } = req.body;
            if (!name || !price || !category_id) {
                return sendResponse(res, 400, false, 'Name, price, and category_id are required');
            }

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const product = await merchantService.createProduct(result.data.id, {
                name,
                description,
                price,
                category_id,
                image_url,
                is_available: is_available !== undefined ? is_available : true,
                stock_quantity: stock_quantity || 0,
                track_stock: track_stock || false,
                sizes: Array.isArray(sizes) ? sizes : [],
                colors: Array.isArray(colors) ? colors : [],
            });
            return sendResponse(res, 201, true, 'Product created', product);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async updateProduct(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const allowed = [
                'name',
                'description',
                'price',
                'category_id',
                'image_url',
                'is_available',
                'stock_quantity',
                'track_stock',
                'sizes',
                'colors',
            ] as const;
            const updates: Record<string, unknown> = {};
            for (const key of allowed) {
                if (req.body[key] !== undefined) updates[key] = req.body[key];
            }
            if (Object.keys(updates).length === 0) {
                return sendResponse(res, 400, false, 'No valid fields to update');
            }

            const product = await merchantService.updateProduct(
                result.data.id,
                req.params.id as string,
                updates,
            );
            return sendResponse(res, 200, true, 'Product updated', product);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async deleteProduct(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            await merchantService.deleteProduct(result.data.id, req.params.id as string);
            return sendResponse(res, 200, true, 'Product deleted');
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // Usually PUT /merchant/products/:id/availability
    async updateProductAvailability(req: AuthRequest, res: Response) {
        try {
            const { is_available } = req.body;
            if (is_available === undefined) return sendResponse(res, 400, false, 'is_available is required');

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            const product = await merchantService.updateProductAvailability(result.data.id, req.params.id as string, is_available);
            return sendResponse(res, 200, true, 'Product availability updated', product);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // --- Orders ---
    async getOrders(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) return sendResponse(res, 404, false, 'Merchant not found');
            const { status } = req.query;
            const pagination = getPaginationOptions(req.query);
            const orders = await merchantService.getOrders(result.data.id, pagination, status as string);
            return sendResponse(res, 200, true, 'Orders fetched', formatPaginatedResponse(orders.data, orders.totalCount, pagination.page, pagination.limit));
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getOrderById(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id as string;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) return sendResponse(res, 404, false, 'Merchant not found');
            const order = await merchantService.getOrderById(result.data.id, req.params.id as string);
            return sendResponse(res, 200, true, 'Order fetched', order);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getIncomingOrders(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const pagination = getPaginationOptions(req.query);
            const orders = await merchantService.getIncomingOrders(result.data.id, pagination);
            return sendResponse(
                res,
                200,
                true,
                'Incoming orders fetched',
                formatPaginatedResponse(orders.data, orders.totalCount, pagination.page, pagination.limit)
            );
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getOngoingOrders(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const pagination = getPaginationOptions(req.query);
            const orders = await merchantService.getOngoingOrders(result.data.id, pagination);
            return sendResponse(res, 200, true, 'Ongoing orders fetched', orders.data);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getCompletedOrders(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const pagination = getPaginationOptions(req.query);
            const orders = await merchantService.getCompletedOrders(result.data.id, pagination);
            return sendResponse(res, 200, true, 'Completed orders fetched', orders.data);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getCancelledOrders(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const pagination = getPaginationOptions(req.query);
            const orders = await merchantService.getCancelledOrders(result.data.id, pagination);
            return sendResponse(res, 200, true, 'Cancelled orders fetched', orders.data);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async updateOrderStatus(req: AuthRequest, res: Response) {
        try {
            const { status } = req.body;
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const allowedMerchantStatuses = [
                OrderStatus.ACCEPTED,
                OrderStatus.PREPARING,
                OrderStatus.READY_FOR_PICKUP,
                OrderStatus.DELIVERED,
            ];

            if (!allowedMerchantStatuses.includes(status)) {
                return sendResponse(res, 400, false, 'Merchants can only set accepted, preparing, ready_for_pickup, or delivered (pickup only)');
            }

            const verificationCode = req.body.code || req.body.pickup_code || req.body.verification_code;
            await ordersService.updateOrderStatus(result.data.id, req.params.id as string, status, verificationCode);
            const detailedOrder = await merchantService.getOrderById(result.data.id, req.params.id as string);

            return sendResponse(res, 200, true, `Order status updated to ${status}`, detailedOrder);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async acceptOrder(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            await ordersService.acceptOrder(result.data.id, req.params.id as string);
            const detailedOrder = await merchantService.getOrderById(result.data.id, req.params.id as string);
            return sendResponse(res, 200, true, 'Order accepted', detailedOrder);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async declineOrder(req: AuthRequest, res: Response) {
        try {
            const { reason } = req.body;
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const order = await ordersService.declineOrder(result.data.id, req.params.id as string, reason);
            return sendResponse(res, 200, true, 'Order declined', order);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async prepareOrder(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const result = await merchantService.getMerchantByUserId(
                req.user.id,
                getMerchantIdFromReq(req),
            );
            const order = await ordersService.updateOrderStatus(result.data.id, req.params.id as string, OrderStatus.PREPARING);
            return sendResponse(res, 200, true, 'Order is now being prepared', order);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async readyForPickupOrder(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const result = await merchantService.getMerchantByUserId(
                req.user.id,
                getMerchantIdFromReq(req),
            );
            const order = await ordersService.updateOrderStatus(result.data.id, req.params.id as string, OrderStatus.READY_FOR_PICKUP);
            return sendResponse(res, 200, true, 'Order is ready for pickup', order);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async pickUpOrder(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const result = await merchantService.getMerchantByUserId(
                req.user.id,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const orderId = req.params.id as string;
            const existing = await merchantService.getOrderById(result.data.id, orderId);
            if (!existing) return sendResponse(res, 404, false, 'Order not found');

            if (String(existing?.fulfillment_type || 'delivery') === 'pickup') {
                return sendResponse(res, 400, false, 'This is a pickup order, not a courier delivery');
            }

            const code = req.body.code || req.body.driver_pickup_code || req.body.claim_code;
            const expectedCode = existing.driver_pickup_code ? String(existing.driver_pickup_code).trim() : '';
            if (!expectedCode) {
                return sendResponse(res, 400, false, 'No rider claim code is assigned to this order yet. Ensure a rider has been assigned.');
            }
            const providedCode = code != null ? String(code).trim() : '';
            if (!providedCode || providedCode !== expectedCode) {
                return sendResponse(res, 400, false, 'Invalid rider claim code. Please check the 4-digit code provided by the rider.');
            }

            const evidenceUrl = req.body.evidence_url || req.body.image_url || req.body.evidence || req.body.photo_url;
            const updatePayload: Record<string, any> = { status: OrderStatus.PICKED_UP };
            if (evidenceUrl) {
                updatePayload.merchant_handover_image = evidenceUrl;
            }

            // Update status to PICKED_UP (and optionally save merchant_handover_image)
            const { error: updateError } = await supabase
                .from('orders')
                .update(updatePayload)
                .eq('id', orderId)
                .eq('merchant_id', result.data.id);

            if (updateError) {
                // If column merchant_handover_image is not yet migrated, fallback to updating status only
                if (updateError.message?.includes('merchant_handover_image')) {
                    const { error: retryError } = await supabase
                        .from('orders')
                        .update({ status: OrderStatus.PICKED_UP })
                        .eq('id', orderId)
                        .eq('merchant_id', result.data.id);
                    if (retryError) throw new Error(retryError.message);
                } else {
                    throw new Error(updateError.message);
                }
            }

            // Save to scalable order_evidence table
            if (evidenceUrl) {
                try {
                    await supabase.from('order_evidence').insert({
                        order_id: orderId,
                        stage: 'merchant_handover_courier',
                        actor_type: 'merchant',
                        actor_id: result.data.id,
                        image_url: evidenceUrl,
                        notes: req.body.notes || 'Handed over to courier with claim verification',
                        metadata: {
                            courier_id: existing.courier_id,
                            timestamp: new Date().toISOString(),
                        },
                    });
                } catch (evidenceErr: any) {
                    console.warn('[order_evidence insert warning]:', evidenceErr?.message);
                }
            }

            const detailedOrder = await merchantService.getOrderById(result.data.id, orderId);

            // Notify User and Courier via Socket & Push
            socketService.emitToUser(detailedOrder.consumer_id, 'order_status_changed', detailedOrder);
            if (detailedOrder.courier_id) {
                socketService.emitToCourier(detailedOrder.courier_id, 'order_status_changed', detailedOrder);
            }

            try {
                await notificationsService.sendPushNotification(
                    detailedOrder.consumer_id,
                    'Order Picked Up!',
                    'The courier has picked up your order and is on the way.',
                    { orderId, status: OrderStatus.PICKED_UP, type: 'order_status_update' }
                );
            } catch (pushErr: any) {
                console.error('[MerchantController] Push notification failed:', pushErr.message);
            }

            return sendResponse(res, 200, true, 'Rider claim verified. Order is now picked up.', detailedOrder);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async onTheWayOrder(req: AuthRequest, res: Response) {
        return sendResponse(res, 403, false, 'On-the-way status is handled by the assigned courier');
    }

    async deliverOrder(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const result = await merchantService.getMerchantByUserId(
                req.user.id,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const orderId = req.params.id as string;
            const existing = await merchantService.getOrderById(result.data.id, orderId);
            if (String(existing?.fulfillment_type || 'delivery') !== 'pickup') {
                return sendResponse(res, 403, false, 'Delivery completion is handled by the assigned courier');
            }

            const verificationCode = req.body.code || req.body.pickup_code || req.body.verification_code;
            const evidenceUrl = req.body.evidence_url || req.body.image_url || req.body.evidence || req.body.photo_url;

            const order = await ordersService.updateOrderStatus(
                result.data.id,
                orderId,
                OrderStatus.DELIVERED,
                verificationCode
            );

            // Record evidence if provided
            if (evidenceUrl) {
                try {
                    await supabase
                        .from('orders')
                        .update({ merchant_handover_image: evidenceUrl })
                        .eq('id', orderId)
                        .eq('merchant_id', result.data.id);

                    await supabase.from('order_evidence').insert({
                        order_id: orderId,
                        stage: 'merchant_handover_customer',
                        actor_type: 'merchant',
                        actor_id: result.data.id,
                        image_url: evidenceUrl,
                        notes: req.body.notes || 'Handed over directly to customer at store',
                        metadata: {
                            pickup_code_verified: true,
                            timestamp: new Date().toISOString(),
                        },
                    });
                } catch (evidenceErr: any) {
                    console.warn('[order_evidence insert warning]:', evidenceErr?.message);
                }
            }

            return sendResponse(res, 200, true, 'Order marked as collected', order);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async getOrderEvidence(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const result = await merchantService.getMerchantByUserId(
                req.user.id,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const orderId = req.params.id as string;
            const { data, error } = await supabase
                .from('order_evidence')
                .select('*')
                .eq('order_id', orderId)
                .order('created_at', { ascending: true });

            if (error) {
                return sendResponse(res, 200, true, 'Order evidence retrieved', []);
            }
            return sendResponse(res, 200, true, 'Order evidence retrieved', data || []);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async uploadEvidence(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');

            const { image, data_url, url } = req.body || {};
            if (url && typeof url === 'string' && /^https?:\/\//i.test(url)) {
                return sendResponse(res, 200, true, 'Image URL accepted', { url });
            }

            let buffer: Buffer | null = null;
            let mime = 'image/jpeg';
            let ext = 'jpg';

            const rawData = data_url || image;
            if (typeof rawData === 'string' && rawData.startsWith('data:')) {
                const match = /^data:([^;]+);base64,(.+)$/.exec(rawData);
                if (match) {
                    mime = match[1];
                    buffer = Buffer.from(match[2], 'base64');
                }
            } else if (typeof rawData === 'string' && rawData.length > 50) {
                buffer = Buffer.from(rawData, 'base64');
            }

            if (!buffer) {
                return sendResponse(res, 400, false, 'Provide a valid image base64, data_url, or url');
            }

            if (mime.includes('png')) ext = 'png';
            else if (mime.includes('webp')) ext = 'webp';

            const path = `evidence/${randomUUID()}.${ext}`;

            // Try 'order-evidence' bucket first, fallback to 'admin-uploads'
            let bucket = 'order-evidence';
            let { error: uploadError } = await supabase.storage.from(bucket).upload(path, buffer, {
                contentType: mime,
                upsert: true,
            });

            if (uploadError) {
                bucket = 'admin-uploads';
                const retryRes = await supabase.storage.from(bucket).upload(path, buffer, {
                    contentType: mime,
                    upsert: true,
                });
                uploadError = retryRes.error;
            }

            if (uploadError) {
                return sendResponse(res, 400, false, `Upload failed: ${uploadError.message}`);
            }

            const { data: publicData } = supabase.storage.from(bucket).getPublicUrl(path);
            return sendResponse(res, 201, true, 'Image uploaded to Supabase Storage', {
                url: publicData.publicUrl,
                path,
                bucket,
            });
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message || 'Upload failed');
        }
    }

    async getEarnings(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success) return sendResponse(res, 404, false, 'Merchant not found');

            const period = typeof req.query?.period === 'string' ? req.query.period : undefined;
            const earnings = await earningsService.getHistory(result.data.id, period);
            return sendResponse(res, 200, true, 'Earnings fetched', earnings);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // --- Product Extras (Add-ons) ---
    async createExtraGroup(req: AuthRequest, res: Response) {
        try {
            const { productId } = req.params;
            const { title, is_required, selection_type } = req.body;

            if (!title) return sendResponse(res, 400, false, 'Group title is required');

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );

            const group = await merchantService.createExtraGroup(result.data.id, productId as string, {
                title,
                is_required,
                selection_type
            });

            return sendResponse(res, 201, true, 'Extra group created', group);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async deleteExtraGroup(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params;
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );

            await merchantService.deleteExtraGroup(result.data.id, id as string);
            return sendResponse(res, 200, true, 'Extra group deleted');
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async addExtraOption(req: AuthRequest, res: Response) {
        try {
            const { groupId } = req.params;
            const { name, price } = req.body;

            if (!name) return sendResponse(res, 400, false, 'Option name is required');

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );

            const option = await merchantService.addExtraOption(result.data.id, groupId as string, {
                name,
                price
            });

            return sendResponse(res, 201, true, 'Extra option added', option);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async deleteExtraOption(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params;
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );

            await merchantService.deleteExtraOption(result.data.id, id as string);
            return sendResponse(res, 200, true, 'Extra option deleted');
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // --- Payout Account Settings ---
    async getBanks(req: Request, res: Response) {
        try {
            const banks = await seerbitService.getBanks();
            return sendResponse(res, 200, true, 'Banks fetched successfully', banks);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async resolvePayoutAccount(req: Request, res: Response) {
        try {
            const { accountNumber, bankCode } = req.body;
            if (!accountNumber || !bankCode) {
                return sendResponse(res, 400, false, 'Account number and bank code are required');
            }

            const resolved = await seerbitService.resolveAccount(accountNumber.toString().trim(), bankCode.toString().trim());

            if (!resolved) {
                return sendResponse(res, 400, false, 'Could not resolve bank account details. Please check the account number and bank.');
            }

            return sendResponse(res, 200, true, 'Account resolved successfully', resolved);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async savePayoutAccount(req: AuthRequest, res: Response) {
        try {
            const { accountNumber, bankCode, bankName, accountName } = req.body;

            if (!accountNumber || !bankCode || !bankName || !accountName) {
                return sendResponse(res, 400, false, 'All payout account details are required');
            }

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) {
                return sendResponse(res, 404, false, 'Merchant store not found');
            }

            const updatedStore = await merchantService.savePayoutAccount(result.data.id, {
                accountNumber: accountNumber.toString().trim(),
                bankCode: bankCode.toString().trim(),
                bankName: bankName.toString().trim(),
                accountName: accountName.toString().trim(),
            });

            return sendResponse(res, 200, true, 'Payout account saved successfully', updatedStore);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // --- Verification (KYC) ---
    async submitVerification(req: AuthRequest, res: Response) {
        try {
            const { isCacRegistered, cacRcNumber, idNumber } = req.body;
            if (isCacRegistered && !cacRcNumber) {
                return sendResponse(res, 400, false, 'CAC RC registration number is required for registered businesses');
            }
            if (!isCacRegistered && !idNumber) {
                return sendResponse(res, 400, false, 'Government ID number (NIN/BVN) is required for individual vendors');
            }

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) {
                return sendResponse(res, 404, false, 'Merchant store not found');
            }

            const updatedStore = await merchantService.submitVerification(result.data.id, userId, req.body);
            return sendResponse(res, 200, true, 'Verification submitted successfully. Account is under review.', updatedStore);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getVerificationStatus(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) {
                return sendResponse(res, 404, false, 'Merchant store not found');
            }

            const status = await merchantService.getVerificationStatus(result.data.id);
            return sendResponse(res, 200, true, 'Verification status retrieved', status);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // --- Withdrawals ---
    async initiateWithdrawal(req: AuthRequest, res: Response) {
        try {
            const { amount } = req.body;
            const numAmount = parseFloat(amount);
            if (isNaN(numAmount) || numAmount <= 0) {
                return sendResponse(res, 400, false, 'Valid withdrawal amount is required');
            }

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) {
                return sendResponse(res, 404, false, 'Merchant store not found');
            }

            const initRes = await merchantService.initiateWithdrawal(result.data.id, userId, numAmount);
            return sendResponse(res, 200, true, initRes.message, initRes);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async confirmWithdrawal(req: AuthRequest, res: Response) {
        try {
            const { amount, otp } = req.body;
            const numAmount = parseFloat(amount);
            if (isNaN(numAmount) || numAmount <= 0 || !otp) {
                return sendResponse(res, 400, false, 'Amount and verification OTP are required');
            }

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) {
                return sendResponse(res, 404, false, 'Merchant store not found');
            }

            const withdrawal = await merchantService.confirmWithdrawal(result.data.id, userId, numAmount, otp.toString());
            return sendResponse(res, 200, true, 'Withdrawal request created successfully and is under processing', withdrawal);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async getWithdrawals(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) {
                return sendResponse(res, 404, false, 'Merchant store not found');
            }

            const list = await merchantService.getWithdrawals(result.data.id);
            return sendResponse(res, 200, true, 'Withdrawal requests retrieved', list);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // --- Device Push ID Registration ---
    async updatePushId(req: AuthRequest, res: Response) {
        try {
            const pushId = req.body.pushId || req.body.push_id || req.body.token;
            if (!pushId) {
                return sendResponse(res, 400, false, 'pushId is required');
            }

            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const userId = req.user.id;
            const result = await merchantService.getMerchantByUserId(
                userId,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) {
                return sendResponse(res, 404, false, 'Merchant store not found');
            }

            const updated = await merchantService.updateStore(result.data.id, { push_id: String(pushId).trim() });
            return sendResponse(res, 200, true, 'Merchant push_id updated successfully', updated);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getReviews(req: AuthRequest, res: Response) {
        try {
            if (!req.user || !req.user.id) return sendResponse(res, 401, false, 'Unauthorized');
            const result = await merchantService.getMerchantByUserId(
                req.user.id,
                getMerchantIdFromReq(req),
            );
            if (!result.success || !result.data) {
                return sendResponse(res, 404, false, 'Merchant store not found');
            }

            const { data: rows, error } = await supabase
                .from('reviews')
                .select('id, rating, comment, order_id, created_at, user:users(first_name, last_name, full_name, avatar_url)')
                .eq('merchant_id', result.data.id)
                .order('created_at', { ascending: false })
                .limit(100);

            if (error) throw new Error(error.message);

            const reviews = rows || [];
            const totalReviews = reviews.length;
            const avg =
                totalReviews > 0
                    ? reviews.reduce((sum: number, r: any) => sum + Number(r.rating || 0), 0) / totalReviews
                    : Number(result.data.rating || 0);

            const breakdown: Record<number, number> = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
            for (const r of reviews) {
                const star = Math.min(5, Math.max(1, Math.round(Number((r as any).rating || 0))));
                breakdown[star] = (breakdown[star] || 0) + 1;
            }

            return sendResponse(res, 200, true, 'Merchant reviews fetched', {
                averageRating: Number(avg.toFixed(1)),
                totalReviews,
                breakdown,
                items: reviews,
            });
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }
}


