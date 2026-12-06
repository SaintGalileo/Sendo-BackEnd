export const DEFAULT_PREPARATION_TIME = '45-60';

/**
 * Normalizes a preparation time value (number or string) into clean "<min>-<max>"
 * or "<n>" format with no extra spaces or "min" suffix (e.g. "45-60").
 */
export function normalizePreparationTime(raw?: unknown): string {
    if (raw === null || raw === undefined) return DEFAULT_PREPARATION_TIME;

    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PREPARATION_TIME;
        return `${Math.round(raw)}`;
    }

    const str = String(raw).trim();
    if (!str) return DEFAULT_PREPARATION_TIME;

    const nums = str.match(/\d+/g);
    if (!nums || nums.length === 0) return DEFAULT_PREPARATION_TIME;

    if (nums.length >= 2) {
        const a = parseInt(nums[0], 10);
        const b = parseInt(nums[1], 10);
        if (a > 0 && b > 0) {
            const min = Math.min(a, b);
            const max = Math.max(a, b);
            return min === max ? `${min}` : `${min}-${max}`;
        }
    }

    const single = parseInt(nums[0], 10);
    if (single > 0) return `${single}`;
    return DEFAULT_PREPARATION_TIME;
}
