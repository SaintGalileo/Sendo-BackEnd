import { Request, Response } from 'express';
import { OrdersService } from './orders.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { sendResponse } from '../../common/utils/response';
import { getPaginationOptions, formatPaginatedResponse } from '../../common/utils/pagination';

const ordersService = new OrdersService();

export class OrdersController {
    async createOrder(req: AuthRequest, res: Response) {
        try {
            const { addressId, notes, merchantNotes, riderNotes, merchant_notes, rider_notes, paymentMethod, paymentReference, fulfillmentType } = req.body;
            const fulfillment = String(fulfillmentType || 'delivery').toLowerCase();

            if (fulfillment === 'delivery' && !addressId) {
                return sendResponse(res, 400, false, 'Address ID is required for delivery orders');
            }

            const order = await ordersService.createOrder(req.user.id, {
                addressId,
                notes,
                merchantNotes: merchantNotes || merchant_notes,
                riderNotes: riderNotes || rider_notes,
                paymentMethod,
                paymentReference,
                fulfillmentType: fulfillment,
            });
            return sendResponse(res, 201, true, 'Order created successfully', order);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getOrders(req: AuthRequest, res: Response) {
        try {
            const pagination = getPaginationOptions(req.query);
            const result = await ordersService.getOrders(req.user.id, pagination);
            return sendResponse(res, 200, true, 'Order history fetched successfully', formatPaginatedResponse(result.data, result.totalCount, pagination.page, pagination.limit));
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getOrderById(req: AuthRequest, res: Response) {
        try {
            const order = await ordersService.getOrderById(req.user.id, req.params.orderId as string);
            return sendResponse(res, 200, true, 'Order fetched successfully', order);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async cancelOrder(req: AuthRequest, res: Response) {
        try {
            const order = await ordersService.cancelOrder(req.user.id, req.params.orderId as string);
            return sendResponse(res, 200, true, 'Order cancelled', order);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async confirmDelivery(req: AuthRequest, res: Response) {
        try {
            const order = await ordersService.confirmDeliveryByCustomer(req.user.id, req.params.orderId as string);
            return sendResponse(res, 200, true, 'Delivery confirmed and settled', order);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async rateOrder(req: AuthRequest, res: Response) {
        try {
            const { rating, merchantRating, courierRating, comment } = req.body;
            const effectiveMerchantRating = merchantRating ?? rating;
            if (!effectiveMerchantRating) {
                return sendResponse(res, 400, false, 'merchantRating (or rating) is required');
            }

            const review = await ordersService.rateOrder(req.user.id, req.params.orderId as string, {
                rating,
                merchantRating,
                courierRating,
                comment
            });
            return sendResponse(res, 201, true, 'Order rated successfully', review);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async getOrderTracking(req: AuthRequest, res: Response) {
        try {
            const tracking = await ordersService.getOrderTracking(req.user.id, req.params.orderId as string);
            return sendResponse(res, 200, true, 'Order tracking retrieved', tracking);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getDeliveryFeeEstimate(req: AuthRequest, res: Response) {
        try {
            const { merchantId, addressId, rideType } = req.query;
            if (!merchantId || !addressId) {
                return sendResponse(res, 400, false, 'merchantId and addressId are required');
            }

            const estimate = await ordersService.getDeliveryFeeEstimate(
                merchantId as string,
                addressId as string,
                req.user.id,
                rideType as string | undefined,
            );
            return sendResponse(res, 200, true, 'Delivery fee estimated', estimate);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }
}
