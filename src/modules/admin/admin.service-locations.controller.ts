import { Request, Response } from 'express';
import { ServiceLocationsService } from '../serviceability/service-locations.service';

const service = new ServiceLocationsService();

export class AdminServiceLocationsController {
    async list(_req: Request, res: Response) {
        try {
            const data = await service.listAllLocationsAdmin();
            return res.status(200).json({ success: true, data });
        } catch (e: any) {
            return res.status(500).json({ success: false, message: e.message || 'Failed to load service locations' });
        }
    }

    async create(req: Request, res: Response) {
        try {
            const data = await service.createLocation(req.body || {});
            return res.status(201).json({ success: true, message: 'Service location added', data });
        } catch (e: any) {
            return res.status(400).json({ success: false, message: e.message || 'Failed to add service location' });
        }
    }

    async update(req: Request, res: Response) {
        try {
            const data = await service.updateLocation(String(req.params.id), req.body || {});
            return res.status(200).json({ success: true, message: 'Service location updated', data });
        } catch (e: any) {
            return res.status(400).json({ success: false, message: e.message || 'Failed to update service location' });
        }
    }

    async remove(req: Request, res: Response) {
        try {
            await service.deleteLocation(String(req.params.id));
            return res.status(200).json({ success: true, message: 'Service location deleted' });
        } catch (e: any) {
            return res.status(400).json({ success: false, message: e.message || 'Failed to delete service location' });
        }
    }
}
