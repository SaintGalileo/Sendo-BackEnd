import { Router, Request, Response } from 'express';
import { supabase } from '../../config/supabase';
import { sendResponse } from '../../common/utils/response';

// Public read-only feed of active promotional banners for the consumer app home screen.
const router = Router();

router.get('/', async (req: Request, res: Response) => {
    try {
        const zone = String(req.query.zone ?? 'all').trim() || 'all';
        const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '20'), 10) || 20, 1), 50);

        const { data, error } = await supabase
            .from('banners')
            .select('id, title, url, zone, image_url, priority')
            .eq('status', 'active')
            .in('zone', ['all', zone])
            .order('priority', { ascending: true })
            .limit(limit);

        if (error) return sendResponse(res, 500, false, error.message);
        return sendResponse(res, 200, true, 'Banners fetched', data || []);
    } catch (error: any) {
        return sendResponse(res, 500, false, error.message || 'Failed to load banners');
    }
});

export default router;
