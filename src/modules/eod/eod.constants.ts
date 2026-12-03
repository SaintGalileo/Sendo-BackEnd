/** Shared constants for the EOD Pulse and GM reporting module. Keep in step with the migrations. */

export const LAGOS_TIMEZONE = 'Africa/Lagos';
export const LAGOS_LABEL = 'Africa/Lagos (WAT, UTC+1)';

export const CITIES = ['Calabar', 'Uyo'] as const;
export type City = (typeof CITIES)[number];

export const PULSE_ROLES = ['city_admin', 'engineer'] as const;
export type PulseRole = (typeof PULSE_ROLES)[number];

export const PRIORITY_STATUSES = ['not_started', 'in_progress', 'done'] as const;
export type PriorityStatus = (typeof PRIORITY_STATUSES)[number];

export const WEEKLY_STATUSES = ['draft', 'submitted'] as const;
export type WeeklyStatus = (typeof WEEKLY_STATUSES)[number];

/** Daily pulses are due at 8:00 PM Lagos time on each Monday-Saturday reporting day. */
export const PULSE_DUE_TIME = '20:00';
/** Weekly reports are due Sunday 8:00 PM Lagos time for the Monday-Saturday week. */
export const WEEKLY_DUE_TIME = '20:00';

/** A daily pulse may be recorded for today or up to this many days back. */
export const PULSE_WINDOW_DAYS = 14;
/** A weekly report may be recorded for the current week or up to this many weeks back. */
export const WEEKLY_WINDOW_WEEKS = 8;

export const MAX_COUNT = 100000;
export const MAX_WEEKLY_COUNT = 1000;
export const NONE_TEXT = 'None';
export const MAX_REPORT_RANGE_DAYS = 366;

/**
 * Launch floor: no report may be dated before this day (Lagos). A daily pulse is dated by its
 * reporting day. A weekly report is due on its Sunday, so its Sunday must be on or after this day.
 * Mirrored by database CHECK constraints.
 */
export const EARLIEST_REPORT_DATE = '2026-12-02';
