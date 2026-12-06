import { Request, Response } from 'express';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { AdminReviewsService } from './admin.reviews.service';
import { requireCudAudit } from './admin.audit';

const service = new AdminReviewsService();

export class AdminReviewsController {
    async list(req: Request, res: Response) {
        const { type, page, limit } = req.query;
        const result = await service.list({
            type: type === 'store' ? 'store' : 'courier',
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async deleteReview(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.deleteReview(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }
}
