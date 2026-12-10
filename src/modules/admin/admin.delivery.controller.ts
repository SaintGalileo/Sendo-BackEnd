import { Request, Response } from 'express';
import { AdminDeliveryService } from './admin.delivery.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireCudAudit } from './admin.audit';

const service = new AdminDeliveryService();

export class AdminDeliveryController {
    async getDeliveryConfig(_req: Request, res: Response) {
        const result = await service.getDeliveryConfig();
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getEffectivePricing(_req: Request, res: Response) {
        const result = await service.getEffectivePricing();
        return res.status(200).json(result);
    }

    async updateDeliveryConfig(req: Request, res: Response) {
        const audit = requireCudAudit((req as AuthRequest).user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.updateDeliveryConfig(req.body || {}, { actor: audit.actor, reason: audit.reason });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async getVehicleCategories(_req: Request, res: Response) {
        const result = await service.getVehicleCategories();
        return res.status(result.success ? 200 : 500).json(result);
    }

    async createVehicleCategory(req: Request, res: Response) {
        const audit = requireCudAudit((req as AuthRequest).user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.createVehicleCategory(req.body || {}, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 201 : 400).json(result);
    }

    async updateVehicleCategory(req: Request, res: Response) {
        const audit = requireCudAudit((req as AuthRequest).user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.updateVehicleCategory(req.params.id as string, req.body || {}, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }
}
