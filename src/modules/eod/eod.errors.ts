/**
 * HTTP-facing errors for the EOD module. Database errors are mapped to safe, generic messages.
 * Raw database text is never returned to the browser, except for messages the database
 * raises on purpose (for example "Reporting date is outside the 14-day window").
 */

export class EodHttpError extends Error {
  readonly status: number;
  readonly details?: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

interface DatabaseErrorLike {
  code?: string;
  message?: string;
}

const CHECK_CONSTRAINT_MESSAGES: Record<string, string> = {
  daily_pulses_reporting_day: 'Reporting day must be Monday to Saturday.',
  weekly_reports_monday: 'The reporting week must start on a Monday.',
  daily_pulses_role_shape: 'These fields do not match your role.',
  weekly_reports_role_shape: 'These fields do not match your role.',
  weekly_reports_submitted_shape: 'The submission status is inconsistent. Try again.',
  gm_priorities_published_shape: 'The publication state is inconsistent. Try again.',
};

function constraintName(message: string | undefined): string | null {
  if (!message) return null;
  const match = /constraint "([^"]+)"/.exec(message);
  return match ? match[1] : null;
}

/** Maps a PostgREST / PostgreSQL error to an HTTP error with a safe message. */
export function toEodError(err: unknown): EodHttpError {
  if (err instanceof EodHttpError) return err;
  const dbErr = (err ?? {}) as DatabaseErrorLike;
  const code = dbErr.code ?? '';
  const message = dbErr.message ?? '';

  if (code === '42501') {
    if (/row-level security/i.test(message)) {
      return new EodHttpError(403, 'You can only change your own records.');
    }
    if (/permission denied/i.test(message)) {
      return new EodHttpError(403, 'You do not have permission for this action.');
    }
    return new EodHttpError(403, message || 'You do not have permission for this action.');
  }
  if (code === '22023') {
    return new EodHttpError(422, message);
  }
  if (code === '23503') {
    // Prefer the constraint name when present — audit FKs are not "missing admin account".
    if (/eod_report_edit_events/i.test(message)) {
      return new EodHttpError(
        422,
        'Could not save the edit reason for this report. Refresh and try again, or contact support if it keeps failing.',
      );
    }
    if (/team_members/i.test(message) || /is_admin|admin account/i.test(message)) {
      return new EodHttpError(
        422,
        'That person does not have a Sendo admin account yet. Create the account first.',
      );
    }
    return new EodHttpError(
      422,
      'A related record is missing (foreign key). Check the person, signups, or linked accounts and try again.',
    );
  }
  if (code === '23505') {
    return new EodHttpError(409, 'A record already exists for this date or week. Reload and try again.');
  }
  if (code === '23514') {
    const name = constraintName(message);
    const friendly =
      (name && CHECK_CONSTRAINT_MESSAGES[name]) ??
      (name?.endsWith('_check')
        ? 'One or more numbers are outside the allowed range (0 to 100,000).'
        : 'Some values are not valid for this record.');
    return new EodHttpError(422, friendly);
  }
  if (code === '22P02') {
    return new EodHttpError(400, 'One or more values have an invalid format.');
  }
  if (code === 'PGRST116') {
    return new EodHttpError(404, 'Record not found.');
  }
  console.error('[eod] database error', { code, message });
  return new EodHttpError(500, 'Something went wrong while saving. Please try again.');
}
