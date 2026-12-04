import { Request, Response } from 'express';
import { AdminFinanceService } from './admin.finance.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireCudAudit } from './admin.audit';

import { parseReportFilters } from './admin.reports.helpers';

const service = new AdminFinanceService();

const toNum = (v: unknown) => (v ? Number(v) : undefined);

export class AdminFinanceController {
    async merchantWallets(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getMerchantWallets({
            page: filters.page,
            limit: filters.limit,
            search: filters.search,
            zone: filters.zone,
            city: filters.city,
            state: filters.state,
            module: filters.module,
        });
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
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getCommissionReport({
            from: filters.from,
            to: filters.to,
            zone: filters.zone,
            city: filters.city,
            state: filters.state,
            module: filters.module,
            merchant_id: filters.merchant_id,
            payment_method: filters.payment_method,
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
