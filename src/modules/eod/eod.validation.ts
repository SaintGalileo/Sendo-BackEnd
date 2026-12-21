/**
 * Input validation for the EOD module (Joi, as used elsewhere in SENDO-BACKEND).
 *
 * Rules:
 *   - Counts are strict JSON numbers: integers 0 to 100,000. Strings, fractions and negatives fail.
 *   - Unknown keys fail. A body that sets user_id, role, city or team_member_id is rejected, not
 *     silently ignored, so a request cannot pretend to act for someone else.
 *   - Text is trimmed. Blank text becomes "None" (daily) or null (weekly, meaning "not entered").
 */
import Joi from 'joi';

import {
  CITIES,
  MAX_COUNT,
  MAX_DAILY_ENGINEER_TEXT,
  MAX_DAILY_ISSUES_TEXT,
  MAX_REPORT_RANGE_DAYS,
  MAX_WEEKLY_COUNT,
  MIN_WEEKLY_REFLECTION_CHARS,
  NONE_TEXT,
  EMPLOYEE_PRIORITY_STATUSES,
  PRIORITY_STATUSES,
  PULSE_ROLES,
  TASK_STATUSES,
  WEEKLY_STATUSES,
} from './eod.constants';
import { isCalendarDate, isMonday, isReportingDay, saturdayOf } from './lagosTime';

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

const calendarDate = Joi.string()
  .trim()
  .custom((value: string, helpers) => (isCalendarDate(value) ? value : helpers.error('date.calendar')), 'calendar date')
  .messages({
    'date.calendar': 'Enter a valid calendar date (YYYY-MM-DD).',
  });

const reportingDate = calendarDate
  .custom((value: string, helpers) =>
    isReportingDay(value) ? value : helpers.error('date.reportingDay'),
  )
  .messages({
    'date.reportingDay':
      'Sunday is for the weekly report, not a daily pulse. Open Weekly Report, or pick Monday to Saturday.',
  });

const weekStartDate = calendarDate
  .custom((value: string, helpers) => (isMonday(value) ? value : helpers.error('date.weekStart')), 'week start')
  .messages({
    'date.weekStart': 'A week must start on a Monday (YYYY-MM-DD).',
  });

const dailyCount = Joi.number().integer().min(0).max(MAX_COUNT).strict();
const weeklyCount = Joi.number().integer().min(0).max(MAX_WEEKLY_COUNT).strict();
const guid = Joi.string().guid({ version: ['uuidv4', 'uuidv5'] });

const requiredText = (max: number) => Joi.string().trim().min(1).max(max);
const optionalText = (max: number) => Joi.string().trim().max(max).empty('').allow(null).default(null);
const dailyText = (max: number) => Joi.string().trim().max(max).empty('').default(NONE_TEXT);

export const cityAdminPulseSchema = Joi.object({
  merchants_contacted: dailyCount.required(),
  couriers_contacted: dailyCount.required(),
  /** Selected verified merchants; count is derived from the array length. */
  merchant_signed_up_ids: Joi.array().items(guid).unique().max(MAX_COUNT).required(),
  courier_recruited_ids: Joi.array().items(guid).unique().max(MAX_COUNT).required(),
  /** Optional client-supplied counts; overwritten from the ID arrays. */
  merchants_signed_up: dailyCount.optional(),
  couriers_recruited: dailyCount.optional(),
  issues_faced: dailyText(MAX_DAILY_ISSUES_TEXT),
  // gm_note is set only via PATCH .../gm-note (not on full pulse upsert).
}).custom((value) => ({
  ...value,
  merchants_signed_up: value.merchant_signed_up_ids.length,
  couriers_recruited: value.courier_recruited_ids.length,
}));

export const engineerPulseSchema = Joi.object({
  worked_on: requiredText(MAX_DAILY_ENGINEER_TEXT).required(),
  challenges: dailyText(MAX_DAILY_ENGINEER_TEXT),
  // gm_note is set only via PATCH .../gm-note.
});

const BLOCKED_NEEDS_REASON = 'A blocked task needs a one-line reason.';

const taskStatusSchema = Joi.object({
  title: requiredText(200).required(),
  status: Joi.string().valid(...TASK_STATUSES).required(),
  // A blocked task must say why. Other statuses may carry an optional note.
  note: Joi.when('status', {
    is: 'blocked',
    then: requiredText(500)
      .required()
      .messages({
        'any.required': BLOCKED_NEEDS_REASON,
        'string.empty': BLOCKED_NEEDS_REASON,
        'string.min': BLOCKED_NEEDS_REASON,
        'string.base': BLOCKED_NEEDS_REASON,
      }),
    otherwise: optionalText(500),
  }),
});

const weeklyIssueSchema = Joi.object({
  text: requiredText(MAX_DAILY_ISSUES_TEXT).required(),
  recurring: Joi.boolean().strict().default(false),
});

const socialLink = Joi.string()
  .trim()
  .uri({ scheme: ['http', 'https'] })
  .max(500)
  .messages({
    'string.uri': 'Each social media link must be a valid http or https URL.',
  });

const submittedReflection = Joi.string()
  .trim()
  .min(MIN_WEEKLY_REFLECTION_CHARS)
  .max(4000)
  .required()
  .messages({
    'string.min': `Write at least ${MIN_WEEKLY_REFLECTION_CHARS} characters so the report is useful.`,
    'string.empty': `Write at least ${MIN_WEEKLY_REFLECTION_CHARS} characters so the report is useful.`,
    'any.required': `Write at least ${MIN_WEEKLY_REFLECTION_CHARS} characters so the report is useful.`,
  });

const sundayExtras = optionalText(4000);

export const cityAdminWeeklySchema = Joi.object({
  version: Joi.number().integer().min(1).strict(),
  status: Joi.string().valid(...WEEKLY_STATUSES).default('draft'),
  social_media_post_count: Joi.when('status', {
    is: 'submitted',
    then: weeklyCount.required().messages({
      'any.required': 'Enter how many social media posts you made (0 is fine).',
    }),
    otherwise: weeklyCount.empty('').allow(null).default(null),
  }),
  social_media_links: Joi.array().items(socialLink).max(50).default([]),
  weekly_issues: Joi.array().items(weeklyIssueSchema).max(30).default([]),
  what_i_tried: Joi.when('status', {
    is: 'submitted',
    then: submittedReflection,
    otherwise: optionalText(4000),
  }),
  what_worked: Joi.when('status', {
    is: 'submitted',
    then: submittedReflection,
    otherwise: optionalText(4000),
  }),
  what_did_not_work: Joi.when('status', {
    is: 'submitted',
    then: submittedReflection,
    otherwise: optionalText(4000),
  }),
  slowed_progress: Joi.when('status', {
    is: 'submitted',
    then: submittedReflection,
    otherwise: optionalText(4000),
  }),
  next_week_priorities: Joi.when('status', {
    is: 'submitted',
    then: submittedReflection,
    otherwise: optionalText(4000),
  }),
  sunday_extras: sundayExtras,
  // gm_note is set only via PATCH .../gm-note.
}).custom((value, helpers) => {
  const count = value.social_media_post_count;
  const links = Array.isArray(value.social_media_links) ? value.social_media_links : [];
  if (count === null || count === undefined) {
    if (links.length > 0) {
      return helpers.message({
        custom: 'Enter the social media post count before adding links, or clear the links.',
      });
    }
    return value;
  }
  if (links.length !== count) {
    return helpers.message({
      custom: `Add exactly ${count} social media link${count === 1 ? '' : 's'} — one valid URL per post.`,
    });
  }
  return value;
});

export const engineerWeeklySchema = Joi.object({
  version: Joi.number().integer().min(1).strict(),
  status: Joi.string().valid(...WEEKLY_STATUSES).default('draft'),
  task_status: Joi.when('status', {
    is: 'submitted',
    then: Joi.array()
      .items(taskStatusSchema)
      .min(1)
      .max(50)
      .required()
      .messages({
        'array.min': 'Add at least one task for this week before submitting.',
        'any.required': 'Add at least one task for this week before submitting.',
      }),
    otherwise: Joi.array().items(taskStatusSchema).max(50).default([]),
  }),
  next_week_priorities: Joi.when('status', {
    is: 'submitted',
    then: submittedReflection,
    otherwise: optionalText(4000),
  }),
  sunday_extras: sundayExtras,
  // gm_note is set only via PATCH .../gm-note.
  // outstanding_work / blockers are legacy — not accepted on write (avoids nulling history).
});

export const priorityCreateSchema = Joi.object({
  assignee_id: guid.required(),
  title: requiredText(200).required(),
  description: Joi.string().trim().max(4000).empty('').default(''),
  week_start_date: weekStartDate.required(),
  deadline_date: calendarDate.required(),
  deadline_time: Joi.string().pattern(TIME_PATTERN).default('17:00'),
  status: Joi.string().valid(...PRIORITY_STATUSES).default('not_started'),
  is_published: Joi.boolean().default(false),
});

export const priorityUpdateSchema = Joi.object({
  assignee_id: guid,
  title: requiredText(200),
  description: Joi.string().trim().max(4000).empty(''),
  week_start_date: weekStartDate,
  deadline_date: calendarDate,
  deadline_time: Joi.string().pattern(TIME_PATTERN),
  status: Joi.string().valid(...PRIORITY_STATUSES),
  is_published: Joi.boolean(),
  // null makes it a plain, unordered target again. 1 is the top priority.
  priority_rank: Joi.number().integer().min(1).max(100).strict().allow(null),
}).min(1);

/** Puts a person's targets for a week in order (first = top priority). An empty list clears the order. */
export const priorityRankSchema = Joi.object({
  assignee_id: guid.required(),
  week_start_date: weekStartDate.required(),
  ordered_ids: Joi.array().items(guid).max(100).required(),
});

export const priorityStatusSchema = Joi.object({
  status: Joi.string().valid(...EMPLOYEE_PRIORITY_STATUSES).required(),
  miss_reason: Joi.string().trim().max(2000).when('status', {
    is: 'not_achieved',
    then: Joi.string().trim().min(3).max(2000).required(),
    otherwise: Joi.any().strip(),
  }),
});

export const rosterUpsertSchema = Joi.object({
  pulse_role: Joi.string().valid(...PULSE_ROLES).required(),
  city: Joi.alternatives().conditional('pulse_role', {
    is: 'city_admin',
    then: Joi.string().valid(...CITIES).required(),
    otherwise: Joi.valid(null).default(null),
  }),
  display_name: requiredText(120).required(),
  active: Joi.boolean().default(true),
});

export interface ReportFilters {
  from: string;
  to: string;
  personUserId?: string;
  city?: (typeof CITIES)[number];
  pulseRole?: (typeof PULSE_ROLES)[number];
}

export const filterQuerySchema = Joi.object({
  from: calendarDate,
  to: calendarDate,
  week: weekStartDate,
  person: guid,
  city: Joi.string().valid(...CITIES),
  role: Joi.string().valid(...PULSE_ROLES),
  format: Joi.string().valid('csv', 'pdf'),
  dataset: Joi.string().valid('daily', 'weekly'),
}).unknown(false);

export const leaderboardQuerySchema = Joi.object({
  period: Joi.string().valid('week', 'month', 'quarter', 'year', 'all').default('week'),
}).unknown(false);

/** MD-only: actionable private note on an existing pulse or weekly report. */
export const gmNoteSchema = Joi.object({
  gm_note: optionalText(2000).required(),
}).unknown(false);

/** MD-only: why this pulse/weekly is being backfilled or edited (audit trail). */
export const gmEditReasonSchema = Joi.object({
  edit_reason: requiredText(2000).required(),
}).unknown(false);

export const exportQuerySchema = filterQuerySchema.keys({
  format: Joi.string().valid('csv', 'pdf').default('csv'),
  dataset: Joi.string().valid('daily', 'weekly').default('daily'),
});

/** Route parameter validators. */
export const reportingDateParam = reportingDate;
export const weekStartParam = weekStartDate;
export const guidParam = guid;

export interface ValidationOutcome<T> {
  ok: true;
  value: T;
}

export interface ValidationFailure {
  ok: false;
  errors: string[];
}

/** Validates a value against a schema and returns either the cleaned value or readable errors. */
export function validateWith<T>(schema: Joi.Schema, input: unknown): ValidationOutcome<T> | ValidationFailure {
  const { error, value } = schema.validate(input ?? {}, { abortEarly: false, stripUnknown: false });
  if (error) {
    return {
      ok: false,
      errors: error.details.map((d) => d.message.replace(/"/g, '')),
    };
  }
  return { ok: true, value: value as T };
}

/**
 * Parses report filters from query parameters. Either `week` (a Monday) or `from` and `to`
 * (inclusive Lagos dates) is required. With neither, the caller decides the default.
 */
export function parseReportFilters(
  query: Record<string, unknown>,
  defaults: { from: string; to: string },
): ValidationOutcome<ReportFilters> | ValidationFailure {
  const outcome = validateWith<Record<string, string>>(filterQuerySchema, query);
  if (!outcome.ok) return outcome;
  const v = outcome.value;

  let from: string;
  let to: string;
  if (v.week) {
    from = v.week;
    to = saturdayOf(v.week);
  } else {
    from = v.from ?? defaults.from;
    to = v.to ?? defaults.to;
  }

  const errors: string[] = [];
  if (from > to) errors.push('The start date must be on or before the end date.');
  const span = daysBetween(from, to);
  if (span > MAX_REPORT_RANGE_DAYS) errors.push(`The date range can be at most ${MAX_REPORT_RANGE_DAYS} days.`);
  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    value: {
      from,
      to,
      personUserId: v.person,
      city: v.city as ReportFilters['city'],
      pulseRole: v.role as ReportFilters['pulseRole'],
    },
  };
}

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}
