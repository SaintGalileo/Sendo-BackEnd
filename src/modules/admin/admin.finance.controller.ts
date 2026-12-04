import { Request, Response } from 'express';
import { AdminFinanceService } from './admin.finance.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireCudAudit } from './admin.audit';

const service = new AdminFinanceService();

const toNum = (v: unknown) => (v ? Number(v) : undefined);

export class AdminFinanceController {
    async merchantWallets(req: Request, res: Response) {
        const { page, limit, search } = req.query;
        const result = await service.getMerchantWallets({ page: toNum(page), limit: toNum(limit), search: search as string });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async courierWallets(req: Request, res: Response) {
        const { page, limit, search } = req.query;
        const result = await service.getCourierWallets({ page: toNum(page), limit: toNum(limit), search: search as string });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async fundsOverview(_req: Request, res: Response) {
        const result = await service.getFundsOverview();
        return res.status(result.success ? 200 : 500).json(result);
    }

    async commissionReport(req: Request, res: Response) {
        const { from, to, dateFrom, dateTo } = req.query;
        const result = await service.getCommissionReport({
            from: (from || dateFrom) as string | undefined,
            to: (to || dateTo) as string | undefined,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getReconciliation(req: Request, res: Response) {
        const result = await service.getReconciliation(String(req.query.date || ''));
        return res.status(result.success ? 200 : 400).json(result);
    }

    async closeReconciliation(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.closeReconciliation(String(req.body?.date || ''), {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }
}
