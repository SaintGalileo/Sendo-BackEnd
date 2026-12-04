import { Request, Response } from 'express';
import { AdminCouponsService } from './admin.coupons.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireCudAudit } from './admin.audit';

const service = new AdminCouponsService();

export class AdminCouponsController {
    async listCoupons(req: Request, res: Response) {
        const { page, limit } = req.query;
        const result = await service.listCoupons(
            page ? Number(page) : undefined,
            limit ? Number(limit) : undefined,
        );
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getCoupon(req: Request, res: Response) {
        const result = await service.getCoupon(req.params.id as string);
        return res.status(result.success ? 200 : 404).json(result);
    }

    async createCoupon(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.createCoupon(req.body, { actor: audit.actor, reason: audit.reason });
        return res.status(result.success ? 201 : 400).json(result);
    }

    async updateCoupon(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.updateCoupon(req.params.id as string, req.body, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async deleteCoupon(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.deleteCoupon(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }
}
