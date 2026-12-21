import { startOfLagosDate } from '../../common/utils/lagosTime';

export interface ReportFilters {
    from?: string;
    to?: string;
    zone?: string;
    city?: string;
    state?: string;
    module?: string;
    merchant_id?: string;
    courier_id?: string;
    customer_id?: string;
    category_id?: string;
    status?: string;
    payment_status?: string;
    payment_method?: string;
    fulfillment_type?: string;
    type?: string;
    search?: string;
    page?: number;
    limit?: number;
}

export function num(v: unknown): number {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

export function round2(n: number): number {
    return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

export function merchantTypeLabel(type: unknown): string {
    const t = String(type || '').trim();
    if (!t) return '—';
    return t
        .split('_')
        .map((p) => (p ? p[0].toUpperCase() + p.slice(1) : p))
        .join(' ');
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function normalizeLagosDateBounds(
    dateFrom?: string,
    dateTo?: string,
): { fromGte?: string; toLt?: string; toLte?: string } {
    const out: { fromGte?: string; toLt?: string; toLte?: string } = {};
    const fromTrim = dateFrom?.trim();
    if (fromTrim) {
        if (DATE_ONLY_RE.test(fromTrim)) {
            out.fromGte = startOfLagosDate(fromTrim).toISOString();
        } else {
            const parsed = new Date(fromTrim);
            if (!Number.isNaN(parsed.getTime())) out.fromGte = parsed.toISOString();
        }
    }

    const toTrim = dateTo?.trim();
    if (toTrim) {
        if (DATE_ONLY_RE.test(toTrim)) {
            const end = startOfLagosDate(toTrim);
            end.setUTCDate(end.getUTCDate() + 1);
            out.toLt = end.toISOString();
        } else {
            const parsed = new Date(toTrim);
            if (!Number.isNaN(parsed.getTime())) out.toLte = parsed.toISOString();
        }
    }
    return out;
}

export function applyLagosDateRange<
    T extends {
        gte: (col: string, val: string) => T;
        lt: (col: string, val: string) => T;
        lte: (col: string, val: string) => T;
    },
>(query: T, dateFrom?: string, dateTo?: string, column = 'created_at'): T {
    const { fromGte, toLt, toLte } = normalizeLagosDateBounds(dateFrom, dateTo);
    let q = query;
    if (fromGte) q = q.gte(column, fromGte);
    if (toLt) q = q.lt(column, toLt);
    else if (toLte) q = q.lte(column, toLte);
    return q;
}

export function resolveOrderStatuses(
    status?: string,
    defaultStatuses: string[] | null = null,
): string[] | null {
    const raw = String(status || '').trim().toLowerCase();
    if (!raw) return defaultStatuses;
    if (raw === 'all') return null;
    const grouped: Record<string, string[]> = {
        preparing: ['preparing', 'ready_for_pickup'],
        processing: ['preparing', 'ready_for_pickup'],
        on_the_way: ['picked_up', 'on_the_way'],
        en_route: ['picked_up', 'on_the_way'],
        canceled: ['cancelled'],
        cancelled: ['cancelled'],
    };
    return grouped[raw] || [raw];
}

export function resolveEffectiveMerchantIds(
    scopeIds: string[] | null,
    merchantId?: string,
): string[] | null {
    const mId = String(merchantId || '').trim();
    if (!mId || mId === 'all') return scopeIds;
    if (scopeIds !== null) {
        return scopeIds.includes(mId) ? [mId] : [];
    }
    return [mId];
}

export function paginateArray<T>(
    items: T[],
    page = 1,
    limit = 20,
): {
    items: T[];
    pagination: { page: number; limit: number; total: number; totalPages: number };
} {
    const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 20), 1), 2000);
    const total = items.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);
    const safePage = totalPages === 0 ? 1 : Math.min(Math.max(Math.floor(Number(page) || 1), 1), totalPages);
    const start = (safePage - 1) * safeLimit;
    return {
        items: items.slice(start, start + safeLimit),
        pagination: {
            page: safePage,
            limit: safeLimit,
            total,
            totalPages,
        },
    };
}

function cleanParam(v: unknown, ignoreValues: string[] = []): string | undefined {
    const s = typeof v === 'string' ? v.trim() : v != null ? String(v).trim() : '';
    if (!s) return undefined;
    if (ignoreValues.includes(s.toLowerCase())) return undefined;
    return s;
}

export function parseReportFilters(query: Record<string, unknown>): ReportFilters {
    const pageRaw = Number(query.page);
    const limitRaw = Number(query.limit);
    return {
        from: cleanParam(query.from ?? query.dateFrom),
        to: cleanParam(query.to ?? query.dateTo),
        zone: cleanParam(query.zone ?? query.zone_id, ['all']),
        city: cleanParam(query.city),
        state: cleanParam(query.state),
        module: cleanParam(query.module ?? query.module_id, ['all']),
        merchant_id: cleanParam(query.merchant_id ?? query.store_id, ['all']),
        courier_id: cleanParam(query.courier_id, ['all']),
        customer_id: cleanParam(query.customer_id, ['all']),
        category_id: cleanParam(query.category_id, ['all']),
        status: cleanParam(query.status),
        payment_status: cleanParam(query.payment_status, ['all']),
        payment_method: cleanParam(query.payment_method, ['all']),
        fulfillment_type: cleanParam(query.fulfillment_type, ['all']),
        type: cleanParam(query.type, ['all']),
        search: cleanParam(query.search),
        page: Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : undefined,
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : undefined,
    };
}
