import { Request, Response } from 'express';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { AdminUsersService } from './admin.users.service';
import { requireAuditReason, requireCudAudit } from './admin.audit';

const service = new AdminUsersService();

export class AdminUsersController {
    async listCustomers(req: Request, res: Response) {
        const { search, page, limit, city, state, zone, status } = req.query;
        const result = await service.listCustomers({
            search: search as string,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            city: city as string | undefined,
            state: state as string | undefined,
            zone: zone as string | undefined,
            status: status as string | undefined,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getCustomer(req: Request, res: Response) {
        const result = await service.getCustomer(req.params.id as string);
        if (!result.success) return res.status(404).json(result);
        return res.json(result);
    }

    async createCustomer(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const body = req.body || {};
        const result = await service.createCustomer(
            {
                first_name: String(body.first_name || body.firstName || ''),
                last_name: String(body.last_name || body.lastName || ''),
                phone: body.phone ? String(body.phone) : undefined,
                email: body.email ? String(body.email) : undefined,
                address: body.address ? String(body.address) : undefined,
            },
            { actor: audit.actor, reason: audit.reason },
        );
        return res.status(result.success ? 201 : 400).json(result);
    }

    async updateCustomer(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.updateCustomer(req.params.id as string, req.body || {}, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async deleteCustomer(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.deleteCustomer(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async updateCustomerStatus(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const active = req.body?.active !== false;
        const result = await service.updateCustomerStatus(req.params.id as string, active, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async markCustomerEmailVerified(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.markCustomerEmailVerified(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async adjustCustomerWallet(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const direction = req.body?.direction === 'debit' ? 'debit' : 'credit';
        const amount = Number(req.body?.amount);
        const result = await service.adjustCustomerWallet(
            req.params.id as string,
            { direction, amount },
            { actor: audit.actor, reason: audit.reason },
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    async listCustomerAddresses(req: Request, res: Response) {
        const result = await service.listCustomerAddresses(req.params.id as string);
        return res.status(result.success ? 200 : 400).json(result);
    }

    async createCustomerAddress(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const { change_note: _c, reason: _r, ...payload } = (req.body || {}) as Record<string, unknown>;
        const result = await service.createCustomerAddress(req.params.id as string, payload, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 201 : 400).json(result);
    }

    async updateCustomerAddress(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const { change_note: _c, reason: _r, ...payload } = (req.body || {}) as Record<string, unknown>;
        const result = await service.updateCustomerAddress(
            req.params.id as string,
            req.params.addressId as string,
            payload,
            { actor: audit.actor, reason: audit.reason },
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    async deleteCustomerAddress(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.deleteCustomerAddress(
            req.params.id as string,
            req.params.addressId as string,
            { actor: audit.actor, reason: audit.reason },
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    async removeCustomerFavorite(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.removeCustomerFavorite(
            req.params.id as string,
            req.params.storeId as string,
            { actor: audit.actor, reason: audit.reason },
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    async listCouriers(req: Request, res: Response) {
        const { search, page, limit, online, status } = req.query;
        const result = await service.listCouriers({
            search: search as string,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
            online: online !== undefined ? online === 'true' : undefined,
            status: status as string | undefined,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getCourier(req: Request, res: Response) {
        const result = await service.getCourier(req.params.id as string);
        if (!result.success) return res.status(404).json(result);
        return res.json(result);
    }

    async updateCourier(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.updateCourier(req.params.id as string, req.body || {}, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async deleteCourier(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.deleteCourier(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async createCourier(req: Request, res: Response) {
        const body = req.body || {};
        const result = await service.createCourier({
            first_name: body.first_name,
            last_name: body.last_name,
            email: body.email,
            phone: body.phone,
            vehicle_type: body.vehicle_type,
            plate_number: body.plate_number,
            date_of_birth: body.date_of_birth,
            avatar_url: body.avatar_url,
        });
        return res.status(result.success ? 201 : 400).json(result);
    }

    async updateCourierStatus(req: AuthRequest, res: Response) {
        const { status, reason, rejection_reason } = req.body || {};
        if (!status) return res.status(400).json({ success: false, message: 'Status is required' });
        const note = reason ?? rejection_reason;
        const needsReason = ['suspended', 'rejected', 'denied'].includes(String(status));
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
        const result = await service.updateCourierStatus(req.params.id as string, status, note, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async setCourierPayoutBank(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const body = req.body || {};
        const result = await service.setCourierPayoutBank(
            req.params.id as string,
            {
                bank_name: body.bank_name,
                bank_code: body.bank_code,
                account_number: body.account_number,
                account_name: body.account_name,
            },
            { actor: audit.actor, reason: audit.reason },
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    async resetCourierPayoutBank(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.resetCourierPayoutBank(req.params.id as string, {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async listMerchants(req: Request, res: Response) {
        const { search, page, limit } = req.query;
        const result = await service.listMerchants({
            search: search as string,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getUsersOverview(req: Request, res: Response) {
        try {
            const { city, state, zone } = req.query;
            const result = await service.getUsersOverview({
                city: city as string | undefined,
                state: state as string | undefined,
                zone: zone as string | undefined,
            });
            return res.json(result);
        } catch (err: any) {
            return res.status(500).json({
                success: false,
                message: err?.message || 'Failed to load users overview',
                data: null,
            });
        }
    }

    async listEmployees(req: Request, res: Response) {
        const { search, page, limit } = req.query;
        const result = await service.listEmployees({
            search: search as string,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getEmployee(req: Request, res: Response) {
        const result = await service.getEmployee(req.params.id as string);
        if (!result.success) return res.status(404).json(result);
        return res.json(result);
    }

    async createEmployee(req: Request, res: Response) {
        const { email, password, first_name, last_name, phone, avatar_url } = req.body || {};
        const result = await service.createEmployee({
            email,
            password,
            first_name,
            last_name,
            phone,
            avatar_url,
        });
        if (!result.success) {
            const status = result.message?.includes('already exists') ? 409 : 400;
            return res.status(status).json(result);
        }
        return res.status(201).json(result);
    }

    async updateEmployee(req: Request, res: Response) {
        const result = await service.updateEmployee(req.params.id as string, req.body || {});
        if (!result.success) {
            const status = result.message === 'Employee not found' ? 404 : 400;
            return res.status(status).json(result);
        }
        return res.json(result);
    }

    async updateEmployeeStatus(req: AuthRequest, res: Response) {
        const active = Boolean(req.body?.active);
        const actorId = req.user?.id as string;
        if (!actorId) {
            return res.status(401).json({ success: false, message: 'Unauthorized', data: null });
        }
        const result = await service.updateEmployeeStatus(req.params.id as string, active, actorId);
        if (!result.success) {
            const status =
                result.message === 'Employee not found'
                    ? 404
                    : result.message?.includes('last remaining') || result.message?.includes('own account')
                      ? 403
                      : 400;
            return res.status(status).json(result);
        }
        return res.json(result);
    }

    async resetEmployeePassword(req: Request, res: Response) {
        const result = await service.sendEmployeePasswordReset(req.params.id as string);
        return res.status(result.success ? 200 : 400).json(result);
    }

    async deleteEmployee(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const result = await service.deleteEmployee(req.params.id as string, audit.actor.id, {
            actor: audit.actor,
            reason: audit.reason,
        });
        if (!result.success) {
            const status =
                result.message === 'Employee not found'
                    ? 404
                    : result.message?.includes('last remaining') || result.message?.includes('own account')
                      ? 403
                      : 400;
            return res.status(status).json(result);
        }
        return res.json(result);
    }
}
