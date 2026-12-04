import { Request, Response } from 'express';
import { AdminTransactionsService } from './admin.transactions.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { actorFromRequest } from './admin.audit';
import { payoutService } from './payout.service';
import { cityAdminService } from './cityAdmin.service';
import { requireCudAudit } from './admin.audit';

const service = new AdminTransactionsService();

function withdrawalHttpStatus(result: { success: boolean; statusCode?: unknown }): number {
    if (result.success) return 200;
    return typeof result.statusCode === 'number' ? result.statusCode : 400;
}

function dateRangeFromQuery(query: Request['query']) {
    const from = (query.from || query.dateFrom) as string | undefined;
    const to = (query.to || query.dateTo) as string | undefined;
    return { from, to };
}

export class AdminTransactionsController {
    async getTransactionReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getTransactionReport(from, to);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getWithdrawRequests(req: Request, res: Response) {
        const type = req.params.type as 'store' | 'courier';
        const { page, limit } = req.query;
        const result = await service.getWithdrawRequests(
            type,
            page ? Number(page) : undefined,
            limit ? Number(limit) : undefined
        );
        return res.json(result);
    }

    async getAccountTransactions(req: Request, res: Response) {
        const { page, limit, dateFrom, dateTo, status, search, from, to } = req.query;
        const result = await service.getAccountTransactions({
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            dateFrom: (dateFrom || from) as string,
            dateTo: (dateTo || to) as string,
            status: status as string,
            search: search as string,
        });
        return res.json(result);
    }

    async createAccountTransaction(req: Request, res: Response) {
        const result = await service.createAccountTransaction(req.body || {});
        return res.status(result.success ? 201 : 400).json(result);
    }

    async getStoreWithdrawals(req: Request, res: Response) {
        const { page, limit, dateFrom, dateTo, status, from, to } = req.query;
        const result = await service.getStoreWithdrawals({
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            dateFrom: (dateFrom || from) as string,
            dateTo: (dateTo || to) as string,
            status: status as string,
        });
        return res.json(result);
    }

    async updateStoreWithdrawalStatus(req: Request, res: Response) {
        const id = req.params.id as string;
        const { status, reason } = req.body || {};
        if (!status) {
            return res.status(400).json({ success: false, message: 'Status is required' });
        }
        const result = await service.updateStoreWithdrawalStatus(
            id,
            status,
            reason,
            actorFromRequest((req as AuthRequest).user),
        );
        return res.status(withdrawalHttpStatus(result)).json(result);
    }

    async listCityAdmins(_req: Request, res: Response) {
        const result = await cityAdminService.list();
        return res.status(result.success ? 200 : 500).json(result);
    }

    async setCityAdmins(req: Request, res: Response) {
        const audit = requireCudAudit((req as AuthRequest).user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const ids = Array.isArray(req.body?.admin_ids) ? req.body.admin_ids.map(String) : [];
        const result = await cityAdminService.setForState(String(req.body?.state || ''), ids, { actor: audit.actor, reason: audit.reason });
        return res.status(result.statusCode || (result.success ? 200 : 400)).json(result);
    }

    /** Start or retry the Paystack transfer for an approved withdrawal. */
    runPayout(kind: 'store' | 'courier') {
        return async (req: Request, res: Response) => {
            const result = await payoutService.run(kind, req.params.id as string, actorFromRequest((req as AuthRequest).user));
            return res.status(withdrawalHttpStatus(result)).json(result);
        };
    }

    /** Ask Paystack for the latest state of the transfer. */
    checkPayout(kind: 'store' | 'courier') {
        return async (req: Request, res: Response) => {
            const result = await payoutService.syncFromProvider(kind, req.params.id as string, actorFromRequest((req as AuthRequest).user));
            return res.status(withdrawalHttpStatus(result)).json(result);
        };
    }

    async getCourierWithdrawals(req: Request, res: Response) {
        const { page, limit, dateFrom, dateTo, status, from, to } = req.query;
        const result = await service.getCourierWithdrawals({
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            dateFrom: (dateFrom || from) as string,
            dateTo: (dateTo || to) as string,
            status: status as string,
        });
        return res.json(result);
    }

    async updateCourierWithdrawalStatus(req: Request, res: Response) {
        const id = req.params.id as string;
        const { status, reason } = req.body || {};
        if (!status) {
            return res.status(400).json({ success: false, message: 'Status is required' });
        }
        const result = await service.updateCourierWithdrawalStatus(
            id,
            status,
            reason,
            actorFromRequest((req as AuthRequest).user),
        );
        return res.status(withdrawalHttpStatus(result)).json(result);
    }

    async getStoreDisbursements(req: Request, res: Response) {
        const { page, limit, dateFrom, dateTo, status } = req.query;
        const result = await service.getStoreDisbursements({
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            dateFrom: dateFrom as string,
            dateTo: dateTo as string,
            status: status as string,
        });
        return res.json(result);
    }

    async getCourierDisbursements(req: Request, res: Response) {
        const { page, limit, dateFrom, dateTo, status } = req.query;
        const result = await service.getCourierDisbursements({
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            dateFrom: dateFrom as string,
            dateTo: dateTo as string,
            status: status as string,
        });
        return res.json(result);
    }

    async getCourierEarnings(_req: Request, res: Response) {
        const result = await service.getCourierEarnings();
        return res.status(result.success ? 200 : 500).json(result);
    }

    async createCourierEarning(req: Request, res: Response) {
        const result = await service.createCourierEarning(req.body || {});
        return res.status(result.success ? 201 : 400).json(result);
    }

    async getDayWiseReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getDayWiseReport(from, to);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getItemWiseReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getItemWiseReport(from, to);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getStoreWiseReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getStoreWiseReport(from, to);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getDisbursementReport(_req: Request, res: Response) {
        const result = await service.getDisbursementReport();
        return res.json(result);
    }

    async getOrderReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getOrderReport(from, to);
        return res.json(result);
    }

    async getExpenseReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getExpenseReport(from, to);
        return res.json(result);
    }

    async getVendorWiseTaxesReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getVendorWiseTaxesReport(from, to);
        return res.json(result);
    }

    async getParcelWiseTaxesReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getParcelWiseTaxesReport(from, to);
        return res.json(result);
    }

    async getRentalTransactionReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getRentalTransactionReport(from, to);
        return res.json(result);
    }

    async getRentalVehicleReport(_req: Request, res: Response) {
        const result = await service.getRentalVehicleReport();
        return res.json(result);
    }

    async getRentalProviderWiseReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getRentalProviderWiseReport(from, to);
        return res.json(result);
    }

    async getRentalTripReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getRentalTripReport(from, to);
        return res.json(result);
    }

    async getRentalProviderWiseTaxesReport(req: Request, res: Response) {
        const { from, to } = dateRangeFromQuery(req.query);
        const result = await service.getRentalProviderWiseTaxesReport(from, to);
        return res.json(result);
    }
}
