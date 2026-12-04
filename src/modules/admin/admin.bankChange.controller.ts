import { Request, Response } from 'express';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireCudAudit } from './admin.audit';
import { bankChangeService } from './bankChange.service';

const toNum = (v: unknown) => (v ? Number(v) : undefined);

export class AdminBankChangeController {
    async list(req: Request, res: Response) {
        const { status, page, limit } = req.query;
        const result = await bankChangeService.list({
            status: typeof status === 'string' ? status : undefined,
            page: toNum(page),
            limit: toNum(limit),
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async decide(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const status = String(req.body?.status || '').toLowerCase();
        if (status !== 'approved' && status !== 'rejected') {
            return res.status(400).json({ success: false, message: 'status must be approved or rejected' });
        }
        const result = await bankChangeService.decide(String(req.params.id), status, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.statusCode || (result.success ? 200 : 400)).json(result);
    }
}
