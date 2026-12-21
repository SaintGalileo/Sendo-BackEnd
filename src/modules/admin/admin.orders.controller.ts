import { Request, Response } from 'express';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { AdminOrdersService } from './admin.orders.service';
import { actorFromRequest, requireCudAudit } from './admin.audit';

const service = new AdminOrdersService();

function lifecycleHandler(
    fn: (id: string, actor: { id: string; email?: string | null }, reason: string, body: Record<string, unknown>) => Promise<{ success: boolean; message?: string; data: unknown }>,
) {
    return async (req: AuthRequest, res: Response) => {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const actor = actorFromRequest(req.user)!;
        const result = await fn(req.params.id as string, actor, audit.reason, (req.body || {}) as Record<string, unknown>);
        return res.status(result.success ? 200 : 400).json(result);
    };
}

export class AdminOrdersController {
    async listOrders(req: Request, res: Response) {
        const { status, payment_status, search, module, city, state, zone, merchant_id, page, limit } = req.query;
        const result = await service.listOrders({
            status: status as string,
            payment_status: payment_status as string,
            search: search as string,
            module: module as string,
            city: city as string,
            state: state as string,
            zone: zone as string,
            merchant_id: merchant_id as string,
            page: page ? Number(page) : undefined,
            limit: limit ? Number(limit) : undefined,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getCounts(req: Request, res: Response) {
        const { module, city, state, zone } = req.query;
        const result = await service.getCounts({
            module: module as string,
            city: city as string,
            state: state as string,
            zone: zone as string,
        });
        return res.status(result.success ? 200 : 500).json(result);
    }

    async getOrder(req: Request, res: Response) {
        const result = await service.getOrder(req.params.id as string);
        if (!result.success) return res.status(404).json(result);
        return res.json(result);
    }

    async cancelOrder(req: Request, res: Response) {
        const result = await service.cancelOrder(req.params.id as string);
        return res.status(result.success ? 200 : 400).json(result);
    }

    async listUnsettled(req: Request, res: Response) {
        const staleMinutes = req.query.staleMinutes ? Number(req.query.staleMinutes) : 30;
        const result = await service.listUnsettledOrders(staleMinutes);
        return res.status(result.success ? 200 : 500).json(result);
    }

    async forceComplete(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const actor = actorFromRequest(req.user) ?? undefined;
        const result = await service.forceCompleteAndSettle(req.params.id as string, actor, audit.reason);
        return res.status(result.success ? 200 : 400).json(result);
    }

    async quoteDeliveryFee(req: Request, res: Response) {
        const body = req.body || {};
        const merchantIds = Array.isArray(body.merchant_ids)
            ? body.merchant_ids.map((id: unknown) => String(id || '').trim()).filter(Boolean)
            : [];
        if (!body.merchant_id && merchantIds.length === 0) {
            return res.status(400).json({ success: false, message: 'merchant_id or merchant_ids is required' });
        }
        const result = await service.quotePosDeliveryFee({
            merchant_id: body.merchant_id ? String(body.merchant_id) : undefined,
            merchant_ids: merchantIds,
            address_id: body.address_id ? String(body.address_id) : undefined,
            delivery_address: body.delivery_address ? String(body.delivery_address) : undefined,
            delivery_lat: body.delivery_lat != null ? Number(body.delivery_lat) : undefined,
            delivery_lng: body.delivery_lng != null ? Number(body.delivery_lng) : undefined,
            courier_id: body.courier_id ? String(body.courier_id) : undefined,
            vehicle_type: body.vehicle_type ? String(body.vehicle_type) : undefined,
        });
        return res.status(result.success ? 200 : 400).json(result);
    }

    async createOrder(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const body = req.body || {};
        const actor = actorFromRequest(req.user)!;
        const result = await service.createPosOrder(
            {
                customer_id: body.customer_id ? String(body.customer_id) : null,
                guest_name: body.guest_name ? String(body.guest_name) : null,
                merchant_id: String(body.merchant_id),
                line_items: Array.isArray(body.line_items) ? body.line_items : body.items || [],
                fulfillment_type: body.fulfillment_type === 'pickup' ? 'pickup' : 'delivery',
                address_id: body.address_id ? String(body.address_id) : undefined,
                delivery_address: body.delivery_address ? String(body.delivery_address) : undefined,
                delivery_lat: body.delivery_lat != null ? Number(body.delivery_lat) : undefined,
                delivery_lng: body.delivery_lng != null ? Number(body.delivery_lng) : undefined,
                delivery_fee: body.delivery_fee != null ? Number(body.delivery_fee) : undefined,
                payment_method: body.payment_method === 'wallet' ? 'wallet' : 'cash',
                notes: body.notes ? String(body.notes) : `[Admin POS] ${audit.reason}`,
            },
            actor,
            audit.reason,
        );
        return res.status(result.success ? 200 : 400).json(result);
    }

    acceptOrder = lifecycleHandler((id, actor, reason) => service.acceptOrderAdmin(id, actor, reason));
    declineOrder = lifecycleHandler((id, actor, reason, body) =>
        service.declineOrderAdmin(id, actor, reason, body.decline_reason ? String(body.decline_reason) : undefined),
    );
    prepareOrder = lifecycleHandler((id, actor, reason) => service.prepareOrderAdmin(id, actor, reason));
    readyOrder = lifecycleHandler((id, actor, reason) => service.readyOrderAdmin(id, actor, reason));
    pickupOrder = lifecycleHandler((id, actor, reason, body) =>
        service.pickupOrderAdmin(id, actor, reason, {
            code: body.code ? String(body.code) : undefined,
            evidence_url: body.evidence_url ? String(body.evidence_url) : undefined,
        }),
    );
    onTheWayOrder = lifecycleHandler((id, actor, reason) => service.onTheWayOrderAdmin(id, actor, reason));
    deliverOrder = lifecycleHandler((id, actor, reason, body) =>
        service.deliverOrderAdmin(id, actor, reason, {
            code: body.code ? String(body.code) : undefined,
            evidence_url: body.evidence_url ? String(body.evidence_url) : undefined,
        }),
    );
}
