import { Request, Response } from 'express';
import { AdminDispatchService } from './admin.dispatch.service';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireCudAudit, writeAuditLog } from './admin.audit';

const service = new AdminDispatchService();

export class AdminDispatchController {
    async listAvailableOrders(req: Request, res: Response) {
        const { page, limit } = req.query;
        const result = await service.listAvailableOrders(
            page ? Number(page) : undefined,
            limit ? Number(limit) : undefined,
        );
        return res.status(result.success ? 200 : 500).json(result);
    }

    async listOngoingOrders(req: Request, res: Response) {
        const { page, limit } = req.query;
        const result = await service.listOngoingOrders(
            page ? Number(page) : undefined,
            limit ? Number(limit) : undefined,
        );
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getCounts(_req: Request, res: Response) {
        const result = await service.getCounts();
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getOverviewMap(_req: Request, res: Response) {
        const result = await service.getOverviewMap();
        return res.status(result.success ? 200 : 500).json(result);
    }

    async assignCourier(req: Request, res: Response) {
        const { courierId } = req.body || {};
        if (!courierId) {
            return res.status(400).json({ success: false, message: 'courierId is required' });
        }
        const audit = requireCudAudit((req as AuthRequest).user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });

        const orderId = req.params.orderId as string;
        const result = await service.assignCourier(orderId, courierId);
        if (result.success) {
            await writeAuditLog({
                action: 'update',
                entityType: 'order',
                entityId: orderId,
                entityLabel: 'Courier assigned manually',
                reason: audit.reason,
                before: { courier_id: null },
                after: { courier_id: courierId },
                actor: audit.actor,
            });
        }
        return res.status(result.success ? 200 : 400).json(result);
    }

    async getRecommendedCouriers(req: Request, res: Response) {
        const limit = req.query.limit ? Number(req.query.limit) : 10;
        const result = await service.getRecommendedCouriers(req.params.orderId as string, limit);
        return res.status(result.success ? 200 : 400).json(result);
    }

    async unassignCourier(req: Request, res: Response) {
        const audit = requireCudAudit((req as AuthRequest).user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });

        const orderId = req.params.orderId as string;
        const result = await service.unassignCourier(orderId, { actor: audit.actor, reason: audit.reason });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async reassignCourier(req: Request, res: Response) {
        const { courierId } = req.body || {};
        if (!courierId) {
            return res.status(400).json({ success: false, message: 'courierId is required' });
        }
        const audit = requireCudAudit((req as AuthRequest).user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });

        const orderId = req.params.orderId as string;
        const result = await service.reassignCourier(orderId, String(courierId), {
            actor: audit.actor,
            reason: audit.reason,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }
}
