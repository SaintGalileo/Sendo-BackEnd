export const DEFAULT_PREPARATION_TIME = '45-60 min';

/**
 * Normalizes a preparation time value (number or string) into clean "<min>-<max> min"
 * or "<n> min" format with no extra spaces around hyphens (e.g. "45-60 min").
 */
export function normalizePreparationTime(raw?: unknown): string {
    if (raw === null || raw === undefined) return DEFAULT_PREPARATION_TIME;

    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PREPARATION_TIME;
        return `${Math.round(raw)} min`;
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
            return min === max ? `${min} min` : `${min}-${max} min`;
        }
    }

    const single = parseInt(nums[0], 10);
    if (single > 0) return `${single} min`;
    return DEFAULT_PREPARATION_TIME;
}
