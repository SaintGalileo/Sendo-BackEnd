import { Request, Response } from 'express';
import { AdminReviewsService } from './admin.reviews.service';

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
}
