/**
 * Validation for admin-created coupons and banners.
 * Pure functions so they can be unit tested without a database.
 */

export type ParseResult<T> =
    | { ok: true; value: T }
    | { ok: false; errors: Record<string, string> };

const CODE_PATTERN = /^[A-Z0-9_-]{3,32}$/;

function isPresent(v: unknown): boolean {
    return v !== undefined;
}

function toNumber(v: unknown): number | null {
    if (v === null || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function toIsoDate(v: unknown): string | null | undefined {
    if (v === null || v === '') return null;
    if (typeof v !== 'string' && !(v instanceof Date)) return undefined;
    const d = new Date(v as string);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function normalizeDiscountType(v: unknown): 'percent' | 'fixed' | null {
    const s = String(v ?? '').trim().toLowerCase();
    if (['percent', 'percentage', '%'].includes(s)) return 'percent';
    if (['fixed', 'amount', 'flat', 'naira'].includes(s)) return 'fixed';
    return null;
}

export type CouponPatch = Partial<{
    code: string;
    title: string;
    discount_type: 'percent' | 'fixed';
    discount_value: number;
    min_order_amount: number;
    max_uses: number | null;
    usage_limit_per_user: number | null;
    is_active: boolean;
    expires_at: string | null;
    customer_id: string | null;
}>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type CouponExisting = { discount_type?: unknown; discount_value?: unknown } | null | undefined;

/**
 * Create: every required field must be present. Update: only the fields supplied are validated,
 * and the percent <= 100 rule uses the stored type/value for whichever half was not supplied.
 */
export function parseCouponInput(body: Record<string, unknown>, existing?: CouponExisting): ParseResult<CouponPatch> {
    const creating = !existing;
    const errors: Record<string, string> = {};
    const patch: CouponPatch = {};

    if (isPresent(body.code) || creating) {
        const code = String(body.code ?? '').trim().toUpperCase();
        if (!CODE_PATTERN.test(code)) {
            errors.code = 'Code must be 3-32 characters: letters, numbers, dash or underscore';
        } else {
            patch.code = code;
        }
    }

    if (isPresent(body.title) || creating) {
        const title = String(body.title ?? '').trim();
        if (!title) errors.title = 'Title is required';
        else if (title.length > 120) errors.title = 'Title must be 120 characters or fewer';
        else patch.title = title;
    }

    if (isPresent(body.discount_type) || creating) {
        const type = normalizeDiscountType(body.discount_type ?? 'percent');
        if (!type) errors.discount_type = 'Discount type must be percent or fixed';
        else patch.discount_type = type;
    }

    if (isPresent(body.discount_value) || creating) {
        const value = toNumber(body.discount_value);
        if (value === null || value <= 0) errors.discount_value = 'Discount value must be greater than 0';
        else patch.discount_value = value;
    }

    const effectiveType =
        patch.discount_type ?? normalizeDiscountType(existing?.discount_type) ?? undefined;
    const effectiveValue = patch.discount_value ?? toNumber(existing?.discount_value) ?? undefined;
    if (effectiveType === 'percent' && effectiveValue !== undefined && effectiveValue > 100 && !errors.discount_value) {
        errors.discount_value = 'A percentage discount cannot be more than 100';
    }

    if (isPresent(body.min_order_amount)) {
        const n = body.min_order_amount === null || body.min_order_amount === '' ? 0 : toNumber(body.min_order_amount);
        if (n === null || n < 0) errors.min_order_amount = 'Minimum order amount cannot be negative';
        else patch.min_order_amount = n;
    }

    for (const key of ['max_uses', 'usage_limit_per_user'] as const) {
        if (!isPresent(body[key])) continue;
        const raw = body[key];
        if (raw === null || raw === '') {
            patch[key] = null;
            continue;
        }
        const n = toNumber(raw);
        if (n === null || !Number.isInteger(n) || n < 1) errors[key] = 'Must be a whole number of 1 or more';
        else patch[key] = n;
    }

    if (isPresent(body.is_active)) {
        patch.is_active = body.is_active === true || body.is_active === 'true';
    }

    if (isPresent(body.customer_id)) {
        const id = body.customer_id === null ? '' : String(body.customer_id).trim();
        if (!id) patch.customer_id = null;
        else if (!UUID_PATTERN.test(id)) errors.customer_id = 'Customer ID must be a valid ID';
        else patch.customer_id = id;
    }

    if (isPresent(body.expires_at)) {
        const iso = toIsoDate(body.expires_at);
        if (iso === undefined) errors.expires_at = 'Expiry must be a valid date';
        else patch.expires_at = iso;
    }

    if (Object.keys(errors).length > 0) return { ok: false, errors };
    if (!creating && Object.keys(patch).length === 0) {
        return { ok: false, errors: { _: 'No fields to update' } };
    }
    return { ok: true, value: patch };
}

export type BannerPatch = Partial<{
    title: string;
    url: string | null;
    zone: string;
    status: 'active' | 'inactive';
    priority: number;
    image_url: string;
}>;

function isHttpOrPath(v: string): boolean {
    if (v.startsWith('/')) return true;
    try {
        const u = new URL(v);
        return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
        return false;
    }
}

export function parseBannerInput(body: Record<string, unknown>, creating: boolean): ParseResult<BannerPatch> {
    const errors: Record<string, string> = {};
    const patch: BannerPatch = {};

    if (isPresent(body.title) || creating) {
        const title = String(body.title ?? '').trim();
        if (!title) errors.title = 'Title is required';
        else if (title.length > 120) errors.title = 'Title must be 120 characters or fewer';
        else patch.title = title;
    }

    if (isPresent(body.image_url) || creating) {
        const image = String(body.image_url ?? '').trim();
        if (!image) errors.image_url = 'A banner image is required';
        else if (!isHttpOrPath(image)) errors.image_url = 'Banner image must be a valid link';
        else patch.image_url = image;
    }

    if (isPresent(body.url)) {
        const link = String(body.url ?? '').trim();
        if (!link) patch.url = null;
        else if (!isHttpOrPath(link)) errors.url = 'Link must start with http(s):// or /';
        else patch.url = link;
    }

    if (isPresent(body.zone)) {
        const zone = String(body.zone ?? '').trim();
        if (!zone || zone.length > 64) errors.zone = 'Zone must be 1-64 characters';
        else patch.zone = zone;
    } else if (creating) {
        patch.zone = 'all';
    }

    if (isPresent(body.status) || creating) {
        const status = String(body.status ?? 'active').trim().toLowerCase();
        if (status !== 'active' && status !== 'inactive') errors.status = 'Status must be active or inactive';
        else patch.status = status;
    }

    if (isPresent(body.priority)) {
        const n = toNumber(body.priority);
        if (n === null || !Number.isInteger(n) || n < 1 || n > 999) errors.priority = 'Priority must be a whole number from 1 to 999';
        else patch.priority = n;
    } else if (creating) {
        patch.priority = 1;
    }

    if (Object.keys(errors).length > 0) return { ok: false, errors };
    if (!creating && Object.keys(patch).length === 0) {
        return { ok: false, errors: { _: 'No fields to update' } };
    }
    return { ok: true, value: patch };
}

export function firstError(errors: Record<string, string>): string {
    return Object.values(errors)[0] || 'Invalid input';
}
