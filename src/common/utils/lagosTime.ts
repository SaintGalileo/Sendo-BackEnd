/**
 * Time helpers for Sendo's operating timezone, Africa/Lagos.
 *
 * Render runs in UTC, so anything that reads "today", "this month" or "what time is it" from the server clock
 * is an hour off for Lagos. Lagos is UTC+1 all year with no daylight saving, so a fixed offset is exact.
 * Merchants may carry their own timezone; availability uses it when it is valid.
 */

export const LAGOS_TIMEZONE = 'Africa/Lagos';

const LAGOS_OFFSET = '+01:00';
const LAGOS_OFFSET_MS = 60 * 60 * 1000;

const toDate = (value: Date | string | number): Date => (value instanceof Date ? value : new Date(value));

/** The Lagos calendar date ('YYYY-MM-DD') of an instant, or null when the value is not a date. */
export function lagosDateKey(value: Date | string | number | null | undefined): string | null {
    if (value === null || value === undefined || value === '') return null;
    const date = toDate(value);
    if (Number.isNaN(date.getTime())) return null;
    return new Date(date.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}

/** The instant at which a Lagos calendar date ('YYYY-MM-DD') begins. */
export function startOfLagosDate(date: string): Date {
    return new Date(`${date}T00:00:00${LAGOS_OFFSET}`);
}

function addDaysToDate(date: string, days: number): string {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

/** ISO string for the start of the current Lagos day, week window, month or year. */
export function lagosPeriodStartIso(period: 'day' | 'last_7_days' | 'month' | 'year', now: Date = new Date()): string {
    const today = lagosDateKey(now) as string;
    let date = today;
    if (period === 'last_7_days') date = addDaysToDate(today, -6);
    else if (period === 'month') date = `${today.slice(0, 7)}-01`;
    else if (period === 'year') date = `${today.slice(0, 4)}-01-01`;
    return startOfLagosDate(date).toISOString();
}

/** A timezone name if the runtime knows it, otherwise Lagos. */
export function resolveTimezone(timeZone?: string | null): string {
    const name = (timeZone || '').trim();
    if (!name) return LAGOS_TIMEZONE;
    try {
        new Intl.DateTimeFormat('en-GB', { timeZone: name });
        return name;
    } catch {
        return LAGOS_TIMEZONE;
    }
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Day name and 24-hour clock ('HH:mm:ss') of an instant as seen in a timezone. */
export function zonedClock(instant: Date, timeZone?: string | null): { dayName: string; time: string } {
    const zone = resolveTimezone(timeZone);
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: zone,
        weekday: 'long',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(instant);

    const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const dayName = DAY_NAMES.find((d) => d.toLowerCase() === pick('weekday').toLowerCase()) ?? pick('weekday');
    return { dayName, time: `${pick('hour')}:${pick('minute')}:${pick('second')}` };
}
