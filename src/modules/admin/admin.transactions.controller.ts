import { Request, Response } from 'express';
import { AdminTransactionsService } from './admin.transactions.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { actorFromRequest } from './admin.audit';
import { payoutService } from './payout.service';
import { cityAdminService } from './cityAdmin.service';
import { requireCudAudit } from './admin.audit';
import { parseRentalReportQuery } from './admin.rental.reports';
import { parseReportFilters } from './admin.reports.helpers';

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
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getAccountTransactions({
            ...filters,
            dateFrom: filters.from,
            dateTo: filters.to,
        });
        return res.json(result);
    }

    async createAccountTransaction(req: Request, res: Response) {
        const result = await service.createAccountTransaction(req.body || {});
        return res.status(result.success ? 201 : 400).json(result);
    }

    async getStoreWithdrawals(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getStoreWithdrawals({
            ...filters,
            dateFrom: filters.from,
            dateTo: filters.to,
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
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getCourierWithdrawals({
            ...filters,
            dateFrom: filters.from,
            dateTo: filters.to,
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
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getStoreDisbursements({
            ...filters,
            dateFrom: filters.from,
            dateTo: filters.to,
        });
        return res.json(result);
    }

    async getCourierDisbursements(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getCourierDisbursements({
            ...filters,
            dateFrom: filters.from,
            dateTo: filters.to,
        });
        return res.json(result);
    }

    async getDisbursementById(req: Request, res: Response) {
        const result = await service.getDisbursementById(req.params.id as string);
        return res.status(withdrawalHttpStatus(result)).json(result);
    }

    async getCourierEarnings(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getCourierEarnings(filters);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async createCourierEarning(req: Request, res: Response) {
        const result = await service.createCourierEarning(req.body || {});
        return res.status(result.success ? 201 : 400).json(result);
    }

    async getDayWiseReport(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getDayWiseReport(filters);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getItemWiseReport(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getItemWiseReport(filters);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getStoreWiseReport(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getStoreWiseReport(filters);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getDisbursementReport(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getDisbursementReport(filters);
        return res.json(result);
    }

    async getOrderReport(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getOrderReport(filters);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getExpenseReport(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getExpenseReport(filters);
        return res.json(result);
    }

    async getVendorWiseTaxesReport(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getVendorWiseTaxesReport(filters);
        return res.json(result);
    }

    async getParcelWiseTaxesReport(req: Request, res: Response) {
        const filters = parseReportFilters(req.query as Record<string, unknown>);
        const result = await service.getParcelWiseTaxesReport(filters);
        return res.json(result);
    }

    async getRentalTransactionReport(req: Request, res: Response) {
        const result = await service.getRentalTransactionReport(
            parseRentalReportQuery(req.query as Record<string, unknown>),
        );
        return res.json(result);
    }

    async getRentalVehicleReport(req: Request, res: Response) {
        const result = await service.getRentalVehicleReport(
            parseRentalReportQuery(req.query as Record<string, unknown>),
        );
        return res.json(result);
    }

    async getRentalProviderWiseReport(req: Request, res: Response) {
        const result = await service.getRentalProviderWiseReport(
            parseRentalReportQuery(req.query as Record<string, unknown>),
        );
        return res.json(result);
    }

    async getRentalTripReport(req: Request, res: Response) {
        const result = await service.getRentalTripReport(
            parseRentalReportQuery(req.query as Record<string, unknown>),
        );
        return res.json(result);
    }

    async getRentalProviderWiseTaxesReport(req: Request, res: Response) {
        const result = await service.getRentalProviderWiseTaxesReport(
            parseRentalReportQuery(req.query as Record<string, unknown>),
        );
        return res.json(result);
    }
}
