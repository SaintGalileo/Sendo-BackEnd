import { Request, Response } from 'express';
import { AuthRequest } from '../../common/middleware/auth.middleware';
import { requireCudAudit } from './admin.audit';
import { kycService } from './kyc.service';

const toNum = (v: unknown) => (v ? Number(v) : undefined);

type Result = { success: boolean; statusCode?: number };
const send = (res: Response, result: Result, okStatus = 200) =>
    res.status(result.statusCode || (result.success ? okStatus : 400)).json(result);

export class AdminKycController {
    async queue(req: AuthRequest, res: Response) {
        const { status, page, limit, assigned } = req.query;
        const result = await kycService.queue({
            status: typeof status === 'string' ? status : 'pending',
            officerId: assigned === 'me' ? req.user?.id : undefined,
            unassigned: assigned === 'none',
            page: toNum(page),
            limit: toNum(limit),
        });
        return send(res, result);
    }

    async getCase(req: Request, res: Response) {
        return send(res, await kycService.getCase(String(req.params.merchantId)));
    }

    async officerCandidates(_req: Request, res: Response) {
        return send(res, await kycService.listOfficerCandidates());
    }

    async regionOfficers(_req: Request, res: Response) {
        return send(res, await kycService.listRegionOfficers());
    }

    async setRegionOfficers(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        const ids = Array.isArray(req.body?.officer_ids) ? req.body.officer_ids.map(String) : [];
        return send(res, await kycService.setRegionOfficers(String(req.body?.state || ''), ids, { actor: audit.actor, reason: audit.reason }));
    }

    async assign(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        return send(
            res,
            await kycService.assign(
                String(req.params.merchantId),
                { officerId: req.body?.officer_id ? String(req.body.officer_id) : null, auto: Boolean(req.body?.auto) },
                { actor: audit.actor, reason: audit.reason },
            ),
        );
    }

    async addDocument(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        return send(
            res,
            await kycService.addDocument(
                String(req.params.merchantId),
                { dataUrl: String(req.body?.data_url || ''), kind: String(req.body?.kind || ''), name: req.body?.name ? String(req.body.name) : undefined },
                { actor: audit.actor, reason: audit.reason },
            ),
            201,
        );
    }

    async saveInspection(req: AuthRequest, res: Response) {
        const audit = requireCudAudit(req.user, req.body);
        if (!audit.ok) return res.status(audit.status).json({ success: false, message: audit.message });
        return send(
            res,
            await kycService.saveInspection(String(req.params.merchantId), req.body || {}, { actor: audit.actor, reason: audit.reason }),
        );
    }
}
