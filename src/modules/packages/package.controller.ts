import { Response } from 'express';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { PackageService } from './package.service';

const packageService = new PackageService();

export class PackageController {
    async getQuote(req: AuthRequest, res: Response) {
        try {
            const { pickupLat, pickupLng, dropoffLat, dropoffLng, vehicleType } = req.body || {};
            if (
                typeof pickupLat !== 'number' ||
                typeof pickupLng !== 'number' ||
                typeof dropoffLat !== 'number' ||
                typeof dropoffLng !== 'number'
            ) {
                return res.status(400).json({
                    success: false,
                    message: 'Pickup and drop-off coordinates are required.',
                });
            }
            const quote = packageService.calculateQuote({
                pickupLat,
                pickupLng,
                dropoffLat,
                dropoffLng,
                vehicleType,
            });
            res.json({ success: true, data: quote });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async createPackage(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await packageService.createAndPayWithWallet(userId, req.body);
            res.status(201).json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getMyPackages(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const orders = await packageService.getCustomerPackages(userId);
            res.json({ success: true, data: orders });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getPackageDetails(req: AuthRequest, res: Response) {
        try {
            const role = req.user?.role === 'courier' ? 'courier' : req.user?.role === 'admin' || req.user?.role === 'super_admin' ? 'admin' : 'customer';
            const data = await packageService.getPackageDetails(String(req.params.id), role);
            res.json({ success: true, data });
        } catch (err: any) {
            res.status(404).json({ success: false, message: err.message });
        }
    }

    async cancelPackage(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await packageService.cancelBeforePickup(userId, String(req.params.id));
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getAvailablePackages(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const jobs = await packageService.getAvailablePackages(userId);
            res.json({ success: true, data: jobs });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async getCourierActivePackages(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const jobs = await packageService.getCourierActivePackages(userId);
            res.json({ success: true, data: jobs });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async acceptPackage(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await packageService.acceptPackage(userId, String(req.params.id));
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async arriveAtPickup(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await packageService.arriveAtPickup(userId, String(req.params.id));
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async confirmPickup(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await packageService.confirmPickup(
                userId,
                String(req.params.id),
                String(req.body?.pin || ''),
                req.body?.photoUrl,
            );
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }

    async confirmDelivery(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) return res.status(401).json({ success: false, message: 'Unauthorized' });
            const order = await packageService.confirmDelivery(
                userId,
                String(req.params.id),
                String(req.body?.pin || ''),
                req.body?.photoUrl,
            );
            res.json({ success: true, data: order });
        } catch (err: any) {
            res.status(400).json({ success: false, message: err.message });
        }
    }
}
