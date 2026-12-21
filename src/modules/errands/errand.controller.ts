import { Response } from 'express';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { ErrandService } from './errand.service';
import { PaystackService } from '../payments/paystack.service';

const errandService = new ErrandService();
const paystackService = new PaystackService();

export class ErrandController {
    async getVerifiedStores(req: AuthRequest, res: Response) {
        try {
            const city = typeof req.query.city === 'string' ? req.query.city : undefined;
            const stores = await errandService.getVerifiedStores(city);
            res.json({ success: true, data: stores });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getBanks(_req: AuthRequest, res: Response) {
        try {
            const banks = await paystackService.listBanks();
            res.json({ success: true, data: banks });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getQuote(req: AuthRequest, res: Response) {
        try {
            const vehicleType = req.body?.vehicleType === 'car' ? 'car' : 'bike';
            const stopsCount = Number(req.body?.stopsCount || 1);
            const quote = errandService.calculateQuote(vehicleType, stopsCount, {
                deliveryLat: typeof req.body?.deliveryLat === 'number' ? req.body.deliveryLat : undefined,
                deliveryLng: typeof req.body?.deliveryLng === 'number' ? req.body.deliveryLng : undefined,
                stops: Array.isArray(req.body?.stops) ? req.body.stops : undefined,
            });
            res.json({ success: true, data: quote });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async createErrand(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const result = await errandService.createErrand(userId, req.body);
            res.status(201).json({ success: true, data: result });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async verifyFeesPayment(req: AuthRequest, res: Response) {
        try {
            const reference = String(req.body?.reference || '').trim();
            if (!reference) return res.status(400).json({ success: false, message: 'Reference is required' });
            const order = await errandService.confirmFeesPaymentByReference(reference);
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getCustomerErrands(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const orders = await errandService.getCustomerErrands(userId);
            res.json({ success: true, data: orders });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getErrandDetails(req: AuthRequest, res: Response) {
        try {
            const orderId = String(req.params.id);
            const role = req.user?.role === 'courier' ? 'courier' : req.user?.role === 'admin' || req.user?.role === 'super_admin' ? 'admin' : 'customer';
            const data = await errandService.getErrandDetails(orderId, role);
            res.json({ success: true, data });
        } catch (err: any) {
            res.status(404).json({ success: false, message: err.message });
        }
    }

    async payStopBasket(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const orderId = String(req.params.id);
            const stopId = String(req.params.stopId);
            const paymentMethod = req.body?.paymentMethod === 'paystack' ? 'paystack' : 'wallet';
            const result = await errandService.payStopBasket(userId, orderId, stopId, paymentMethod);
            res.json({ success: true, data: result });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async verifyBasketPayment(req: AuthRequest, res: Response) {
        try {
            const reference = String(req.body?.reference || '').trim();
            if (!reference) return res.status(400).json({ success: false, message: 'Reference is required' });
            const stop = await errandService.confirmBasketPaymentByReference(reference);
            res.json({ success: true, data: stop });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    // Courier endpoints
    async getAvailableErrands(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const jobs = await errandService.getAvailableErrandsForCourier(userId);
            res.json({ success: true, data: jobs });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getCourierActiveErrands(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const jobs = await errandService.getCourierActiveErrands(userId);
            res.json({ success: true, data: jobs });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async acceptErrand(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await errandService.acceptErrand(userId, String(req.params.id));
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async markAtStop(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await errandService.markAtStop(userId, String(req.params.id), String(req.params.stopId));
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async submitStopBill(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const result = await errandService.submitStopBill(
                userId,
                String(req.params.id),
                String(req.params.stopId),
                req.body,
            );
            res.json({ success: true, data: result });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async uploadFinalReceipt(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const stop = await errandService.uploadFinalReceipt(
                userId,
                String(req.params.id),
                String(req.params.stopId),
                String(req.body?.receiptPhotoUrl || ''),
            );
            res.json({ success: true, data: stop });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async startDelivery(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await errandService.startDelivery(userId, String(req.params.id));
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async confirmDeliveryPin(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await errandService.confirmDeliveryPin(
                userId,
                String(req.params.id),
                String(req.body?.pin || ''),
            );
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    // Ops / Admin endpoints
    async getOpsQueue(_req: AuthRequest, res: Response) {
        try {
            const queue = await errandService.getOpsQueue();
            res.json({ success: true, data: queue });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async approveUnlistedStopAccount(req: AuthRequest, res: Response) {
        try {
            const stop = await errandService.approveUnlistedStopAccount(String(req.params.stopId));
            res.json({ success: true, data: stop });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async markStorePaidManual(req: AuthRequest, res: Response) {
        try {
            const stop = await errandService.markStorePaidManual(
                String(req.params.stopId),
                req.body?.externalRef,
            );
            res.json({ success: true, data: stop });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }
}
