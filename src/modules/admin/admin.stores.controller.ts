import { Request, Response } from 'express';
import { AdminStoresService } from './admin.stores.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireAuditReason, requireCudAudit } from './admin.audit';

const service = new AdminStoresService();

export class AdminStoresController {
    async listStores(req: Request, res: Response) {
        const { search, type, status, module, city, state, zone, page, limit } = req.query;
        const result = await service.listStores({
            search: search as string,
            type: type as string,
            status: status as string,
            module: module as string,
            city: city as string,
            state: state as string,
            zone: zone as string,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getStore(req: Request, res: Response) {
        const result = await service.getStore(req.params.id as string);
        if (!result.success) return res.status(404).json(result);
        return res.json(result);
    }

    async getStoreFinance(req: Request, res: Response) {
        const result = await service.getStoreFinance(req.params.id as string);
        if (!result.success) return res.status(result.message === 'Store not found' ? 404 : 500).json(result);
        return res.json(result);
    }

    async updateStoreStatus(req: AuthRequest, res: Response) {
        const { status, reason, rejection_reason, force } = req.body || {};
        if (!status) return res.status(400).json({ success: false, message: 'Status is required' });
        const note = reason ?? rejection_reason;
        const needsReason = ['suspended', 'rejected'].includes(String(status));
        if (needsReason && !requireAuditReason(note)) {
            return res.status(400).json({
                success: false,
                message: 'A reason is required (min 3 characters) for this status change',
            });
        }
        const audit = requireCudAudit(req.user, {
            reason: requireAuditReason(note) || `Status set to ${status}`,
        });
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.updateStoreStatus(
            req.params.id as string,
            status,
            note,
            { actor: audit.actor, reason: audit.reason },
            Boolean(force),
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    async updateStore(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.updateStore(req.params.id as string, req.body || {}, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async deleteStore(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.deleteStore(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async createStore(req: AuthRequest, res: Response) {
        const body = req.body || {};
        const audit = requireCudAudit(req.user, body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.createStore(
            {
                name: body.name,
                type: body.type,
                owner_name: body.owner_name,
                first_name: body.first_name,
                last_name: body.last_name,
                status: body.status,
                phone: body.phone,
                email: body.email,
                address: body.address,
                city: body.city,
                state: body.state,
                postal_code: body.postal_code,
                country: body.country,
                latitude: body.latitude,
                longitude: body.longitude,
                logo_url: body.logo_url,
                banner_url: body.banner_url,
                description: body.description,
                opening_time: body.opening_time,
                closing_time: body.closing_time,
                active_days: body.active_days,
                off_days: body.off_days,
                is_pickup_only: body.is_pickup_only,
                delivery_radius: body.delivery_radius,
                preparation_time: body.preparation_time,
                delivery_fee: body.delivery_fee,
                area: body.area,
                service_areas: body.service_areas,
                categories: body.categories,
                fulfillment_modes: body.fulfillment_modes,
                secondary_phone: body.secondary_phone,
                timezone: body.timezone,
            },
            { actor: audit.actor, reason: audit.reason },
        );
        return res.status(result.success ? 201 : 400).json(result);
    }

    async bulkCreateStores(req: Request, res: Response) {
        const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
        const result = await service.bulkCreateStores(rows);
        return res.status(result.success ? 200 : 400).json(result);
    }

    async resolveStorePayoutAccount(req: Request, res: Response) {
        const { account_number, bank_code } = req.body || {};
        if (!account_number || !bank_code) {
            return res.status(400).json({ success: false, message: 'account_number and bank_code are required' });
        }
        const result = await service.resolveStorePayoutAccount(
            String(account_number),
            String(bank_code),
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    async setStorePayoutBank(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const body = req.body || {};
        const result = await service.setStorePayoutBank(
            req.params.id as string,
            {
                bankName: String(body.bank_name || body.bankName || ''),
                bankCode: String(body.bank_code || body.bankCode || ''),
                accountNumber: String(body.account_number || body.accountNumber || ''),
                accountName: String(body.account_name || body.accountName || ''),
            },
            { actor: audit.actor, reason: audit.reason },
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    async refreshStoreVirtualAccount(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.refreshStoreVirtualAccount(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }
}
