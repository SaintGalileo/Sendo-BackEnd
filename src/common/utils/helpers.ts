import { zonedClock } from './lagosTime';

/**
 * Checks if a merchant is currently available for orders.
 * A merchant is available if:
 * 1. They are manually toggled to 'online' (is_online is true)
 * 2. The current time is within their operating hours.
 * 3. The current day is within their active days.
 * 
 * @param merchant The merchant object from the database
 * @returns boolean
 */
export const isMerchantAvailable = (merchant: any): boolean => {
    // 1. Manual Toggle Check
    // Handle both 'is_online' boolean and 'status' string formats consistently
    if (merchant.is_online === false) return false;
    if (merchant.status && ['offline', 'closed', 'busy'].includes(merchant.status.toLowerCase())) {
        // 'busy' might still mean they are technically 'online' for discovery but not 'available' for new orders.
        // For now, we treat 'busy' as unavailable for the 'online' badge clarity.
        return false;
    }

    // Opening hours are local to the merchant, not to the server (Render runs in UTC).
    // A merchant can carry its own timezone; otherwise Africa/Lagos applies.
    const { dayName: currentDayName, time: currentTimeString } = zonedClock(new Date(), merchant.timezone);

    // 2. Active Days Check

    if (merchant.active_days && Array.isArray(merchant.active_days) && merchant.active_days.length > 0) {
        // Ensure case-insensitive comparison
        const isActiveDay = merchant.active_days.some((day: string) => 
            day.trim().toLowerCase() === currentDayName.toLowerCase()
        );
        if (!isActiveDay) return false;
    }

    // 3. Operating Hours Check
    if (!merchant.opening_time || !merchant.closing_time) return true; // Assume 24/7 if not set

    const parseTimeToSeconds = (raw: string): number | null => {
        const s = String(raw || '').trim();
        const ampm = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/i);
        if (ampm) {
            let h = parseInt(ampm[1], 10);
            const m = parseInt(ampm[2], 10);
            const sec = parseInt(ampm[3] || '0', 10);
            const mer = ampm[4].toUpperCase();
            if (mer === 'PM' && h < 12) h += 12;
            if (mer === 'AM' && h === 12) h = 0;
            return h * 3600 + m * 60 + sec;
        }
        const parts = s.split(':').map((p) => parseInt(p, 10));
        if (isNaN(parts[0])) return null;
        return (parts[0] || 0) * 3600 + (parts[1] || 0) * 60 + (parts[2] || 0);
    };

    const currentSeconds = parseTimeToSeconds(currentTimeString) ?? 0;
    const openSec = parseTimeToSeconds(merchant.opening_time);
    const closeSec = parseTimeToSeconds(merchant.closing_time);
    if (openSec === null || closeSec === null) return true;

    // Handle overnight hours (e.g., Opening 22:00 to Closing 04:00)
    if (openSec > closeSec) {
        return currentSeconds >= openSec || currentSeconds < closeSec;
    }

    return currentSeconds >= openSec && currentSeconds < closeSec;
};
