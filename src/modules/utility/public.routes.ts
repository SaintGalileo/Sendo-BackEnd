import { Router, Request, Response } from 'express';
import { AdminSettingsService } from '../admin/admin.settings.service';

/**
 * Read-only, unauthenticated content the apps need before sign-in (legal pages, public business details).
 * Everything returned here is whitelisted field by field: admin settings can hold other values that must never leave
 * the server, so nothing is passed through wholesale.
 */
const router = Router();
const settings = new AdminSettingsService();

const PAGE_KEYS = ['terms-and-conditions', 'privacy-policy', 'about-us', 'refund', 'cancelation', 'shipping-policy'] as const;

function text(value: unknown, max = 200_000): string {
    return typeof value === 'string' ? value.slice(0, max) : '';
}

function flag(value: unknown, fallback: boolean): boolean {
    return typeof value === 'boolean' ? value : fallback;
}

router.get('/pages', async (_req: Request, res: Response) => {
    const entries = await Promise.all(
        PAGE_KEYS.map(async (key) => {
            const result = await settings.getCmsPage(key);
            const content = text((result.data as Record<string, unknown>)?.content);
            return { key, available: content.trim().length > 0 };
        }),
    );
    res.set('Cache-Control', 'public, max-age=60');
    return res.status(200).json({ success: true, data: entries });
});

router.get('/pages/:key', async (req: Request, res: Response) => {
    const key = String(req.params.key || '');
    if (!(PAGE_KEYS as readonly string[]).includes(key)) {
        return res.status(404).json({ success: false, message: 'Page not found' });
    }
    const result = await settings.getCmsPage(key);
    const content = text((result.data as Record<string, unknown>)?.content);
    res.set('Cache-Control', 'public, max-age=60');
    return res.status(200).json({ success: true, data: { key, content } });
});

router.get('/config', async (_req: Request, res: Response) => {
    const [app, login, social] = await Promise.all([
        settings.getAppSettings(),
        settings.getLoginSettings(),
        settings.getCmsPage('social'),
    ]);
    const a = (app.data ?? {}) as Record<string, unknown>;
    const l = (login.data ?? {}) as Record<string, unknown>;
    const s = (social.data ?? {}) as Record<string, unknown>;

    res.set('Cache-Control', 'public, max-age=60');
    return res.status(200).json({
        success: true,
        data: {
            business: {
                name: text(a.business_name, 120),
                support_email: text(a.support_email, 200),
                currency: text(a.currency, 8) || 'NGN',
                timezone: text(a.timezone, 64) || 'Africa/Lagos',
                distance_unit: text(a.distance_unit, 4) || 'KM',
                order_auto_cancel_mins: Number.isFinite(Number(a.order_auto_cancel_mins)) ? Number(a.order_auto_cancel_mins) : 3,
            },
            login: {
                welcome_title: text(l.welcome_title, 200),
                background_image_url: text(l.background_image_url, 500),
                email_login: flag(l.email_login, true),
                phone_login: flag(l.phone_login, true),
                social_login: flag(l.social_login, false),
            },
            social: {
                facebook: text(s.facebook, 300),
                twitter: text(s.twitter, 300),
                instagram: text(s.instagram, 300),
                tiktok: text(s.tiktok, 300),
                youtube: text(s.youtube, 300),
                website: text(s.website, 300),
            },
        },
    });
});

export default router;
