import { Request, Response } from 'express';
import { AdminBannersService } from './admin.banners.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireCudAudit } from './admin.audit';

const service = new AdminBannersService();

export class AdminBannersController {
    async list(req: Request, res: Response) {
        const { page, limit } = req.query;
        const result = await service.list(page ? Number(page) : undefined, limit ? Number(limit) : undefined);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async get(req: Request, res: Response) {
        const result = await service.get(req.params.id as string);
        return res.status(result.success ? 200 : 404).json(result);
    }

    async create(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.create(req.body, { actor: audit.actor, reason: audit.reason });
        return res.status(result.success ? 201 : 400).json(result);
    }

    async update(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.update(req.params.id as string, req.body, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async delete(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.delete(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }
}
