import { Request, Response } from 'express';
import { CourierService } from './courier.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { sendResponse } from '../../common/utils/response';
import { getPaginationOptions, formatPaginatedResponse } from '../../common/utils/pagination';
import { SeerBitService } from '../payments/seerbit.service';

const seerbitService = new SeerBitService();
import { OrderStatus } from '../../common/constants/orderStatus';

const courierService = new CourierService();

export class CourierController {
    // Profile
    async getProfile(req: AuthRequest, res: Response) {
        try {
            const profile = await courierService.getProfileWithUser(req.user.id);
            return sendResponse(res, 200, true, 'Profile fetched', profile);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async updateProfile(req: AuthRequest, res: Response) {
        try {
            const profile = await courierService.updateProfile(req.user.id, req.body);
            return sendResponse(res, 200, true, 'Profile updated', profile);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async updatePushId(req: AuthRequest, res: Response) {
        try {
            const pushId = req.body.pushId || req.body.push_id || req.body.token;
            if (!pushId) {
                return sendResponse(res, 400, false, 'pushId is required');
            }

            const updated = await courierService.updatePushId(req.user.id, String(pushId).trim());
            return sendResponse(res, 200, true, 'Courier push_id updated successfully', updated);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // Availability
    async goOnline(req: AuthRequest, res: Response) {
        try {
            const {
                lat,
                lng,
                heading,
                speed,
                accuracy,
                batteryLevel,
                deviceId,
                source
            } = req.body || {};

            const status = await courierService.setOnlineStatus(req.user.id, true, {
                lat,
                lng,
                heading,
                speed,
                accuracy,
                batteryLevel,
                deviceId,
                source
            });
            return sendResponse(res, 200, true, 'Courier is now online', status);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async goOffline(req: AuthRequest, res: Response) {
        try {
            const status = await courierService.setOnlineStatus(req.user.id, false);
            return sendResponse(res, 200, true, 'Courier is now offline', status);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getStatus(req: AuthRequest, res: Response) {
        try {
            const status = await courierService.getStatus(req.user.id);
            return sendResponse(res, 200, true, 'Courier status fetched', status);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // Orders available
    async getAvailableOrders(req: AuthRequest, res: Response) {
        try {
            const { lat, lng } = req.query;
            const orders = await courierService.getAvailableOrders(req.user.id, { lat, lng });
            return sendResponse(res, 200, true, 'Available orders fetched', orders);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getOrderById(req: AuthRequest, res: Response) {
        try {
            const { lat, lng } = req.query;
            const order = await courierService.getOrderByIdForCourier(req.user.id, req.params.orderId as string, { lat, lng });
            return sendResponse(res, 200, true, 'Order details fetched', order);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async getDeliveries(req: AuthRequest, res: Response) {
        try {
            const status = req.query.status as 'ongoing' | 'completed' | 'cancelled' | undefined;
            const allowedStatuses = ['ongoing', 'completed', 'cancelled'] as const;

            if (status && !allowedStatuses.includes(status)) {
                return sendResponse(res, 400, false, 'Invalid status. Use ongoing, completed, or cancelled');
            }

            const deliveries = status
                ? await courierService.getDeliveries(req.user.id, status)
                : await courierService.getDeliveries(req.user.id);
            return sendResponse(
                res,
                200,
                true,
                status ? `${status} deliveries fetched` : 'Courier deliveries fetched',
                deliveries
            );
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async acceptOrder(req: AuthRequest, res: Response) {
        try {
            const { lat, lng } = req.body || {};
            const order = await courierService.acceptOrder(req.user.id, req.params.orderId as string, { lat, lng });
            return sendResponse(res, 200, true, 'Order accepted', order);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async rejectOrder(req: AuthRequest, res: Response) {
        try {
            await courierService.rejectOrder(req.user.id, req.params.orderId as string);
            return sendResponse(res, 200, true, 'Order rejected');
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // Delivery Process
    async pickedUpOrder(req: AuthRequest, res: Response) {
        try {
            const code = req.body?.code || req.body?.driver_pickup_code || req.body?.claim_code;
            const order = await courierService.updateOrderDeliveryStatus(req.user.id, req.params.orderId as string, OrderStatus.PICKED_UP, code);
            return sendResponse(res, 200, true, 'Order picked up', order);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async deliveredOrder(req: AuthRequest, res: Response) {
        try {
            const code = req.body?.code || req.body?.delivery_code || req.body?.verification_code;
            const proofPhotoUrl = req.body?.proofPhotoUrl || req.body?.proof_photo_url || req.body?.imageUrl;
            const lat = req.body?.lat != null ? Number(req.body.lat) : undefined;
            const lng = req.body?.lng != null ? Number(req.body.lng) : undefined;
            const order = await courierService.updateOrderDeliveryStatus(
                req.user.id,
                req.params.orderId as string,
                OrderStatus.DELIVERED,
                code,
                { proofPhotoUrl, lat, lng },
            );
            return sendResponse(res, 200, true, 'Order delivered', order);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async cancelDelivery(req: AuthRequest, res: Response) {
        try {
            // E.g. issue with vehicle
            const order = await courierService.updateOrderDeliveryStatus(req.user.id, req.params.orderId as string, OrderStatus.READY_FOR_PICKUP);
            // Also unset courier_id in a real system so it can be re-assigned. 
            // Simplified here.
            return sendResponse(res, 200, true, 'Delivery cancelled by courier, order returned to pool', order);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    // Earnings
    async getEarnings(req: AuthRequest, res: Response) {
        try {
            const earnings = await courierService.getEarnings(req.user.id);
            return sendResponse(res, 200, true, 'Earnings fetched', earnings);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    async getEarningsHistory(req: AuthRequest, res: Response) {
        try {
            const pagination = getPaginationOptions(req.query);
            const earnings = await courierService.getEarningsHistory(req.user.id, pagination);
            return sendResponse(res, 200, true, 'Earnings history fetched', formatPaginatedResponse(earnings.data, earnings.totalCount, pagination.page, pagination.limit));
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }

    // Payout Account & Withdrawals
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
                return sendResponse(res, 400, false, 'accountNumber, bankCode, bankName, and accountName are required');
            }
            const updated = await courierService.savePayoutAccount(req.user.id, {
                accountNumber: accountNumber.toString().trim(),
                bankCode: bankCode.toString().trim(),
                bankName: bankName.toString().trim(),
                accountName: accountName.toString().trim(),
            });
            return sendResponse(
                res,
                200,
                true,
                (updated as any)?.pending_bank_change
                    ? 'Your bank change was submitted for review. Your current account stays in use until it is approved.'
                    : 'Payout account saved successfully',
                updated,
            );
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async initiateWithdrawal(req: AuthRequest, res: Response) {
        try {
            const numAmount = Number(req.body?.amount);
            if (!Number.isFinite(numAmount) || numAmount <= 0) {
                return sendResponse(res, 400, false, 'Valid withdrawal amount is required');
            }
            const result = await courierService.initiateWithdrawal(req.user.id, numAmount);
            return sendResponse(res, 200, true, result.message, result);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async confirmWithdrawal(req: AuthRequest, res: Response) {
        try {
            const numAmount = Number(req.body?.amount);
            const otp = req.body?.otp;
            if (!Number.isFinite(numAmount) || numAmount <= 0) {
                return sendResponse(res, 400, false, 'Valid withdrawal amount is required');
            }
            if (!otp || String(otp).trim().length < 6) {
                return sendResponse(res, 400, false, '6-digit OTP code is required');
            }
            const withdrawal = await courierService.confirmWithdrawal(req.user.id, numAmount, String(otp));
            return sendResponse(res, 200, true, 'Withdrawal request created successfully', withdrawal);
        } catch (error: any) {
            return sendResponse(res, 400, false, error.message);
        }
    }

    async getWithdrawals(req: AuthRequest, res: Response) {
        try {
            const withdrawals = await courierService.getWithdrawals(req.user.id);
            return sendResponse(res, 200, true, 'Withdrawals fetched', withdrawals);
        } catch (error: any) {
            return sendResponse(res, 500, false, error.message);
        }
    }
}
