import { supabase } from '../../config/supabase';

/** How long a merchant has to accept an order before it is cancelled. This was fixed at 3 minutes before it became a setting. */
export const DEFAULT_AUTO_CANCEL_MINS = 3;
const MAX_AUTO_CANCEL_MINS = 24 * 60;
const CACHE_MS = 60_000;

/**
 * Turn the saved "cancel unaccepted orders after N minutes" value into milliseconds.
 * Returns null when automatic cancelling is switched off (0), and the old 3 minute default when nothing valid is saved.
 */
export function autoCancelMsFromSetting(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return DEFAULT_AUTO_CANCEL_MINS * 60_000;
    const mins = Number(value);
    if (!Number.isFinite(mins) || mins < 0) return DEFAULT_AUTO_CANCEL_MINS * 60_000;
    if (mins === 0) return null;
    return Math.min(mins, MAX_AUTO_CANCEL_MINS) * 60_000;
}

let cached: { at: number; ms: number | null } | null = null;

/** Read the saved auto-cancel window from admin settings, cached briefly so order creation stays fast. */
export async function getOrderAutoCancelMs(): Promise<number | null> {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.ms;
    let ms: number | null = DEFAULT_AUTO_CANCEL_MINS * 60_000;
    try {
        const { data } = await supabase.from('admin_settings').select('value').eq('key', 'app').maybeSingle();
        const saved = (data?.value as Record<string, unknown> | null | undefined)?.order_auto_cancel_mins;
        ms = autoCancelMsFromSetting(saved);
    } catch {
        // Fall back to the default if settings cannot be read.
    }
    cached = { at: Date.now(), ms };
    return ms;
}
