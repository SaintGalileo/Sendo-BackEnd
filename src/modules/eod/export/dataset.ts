/**
 * Export tables built from the same overview the MD sees, so CSV and PDF match the screen.
 * Daily rows include every expected reporting day, marked submitted, missing, due or upcoming.
 * Weekly rows include the per-person roll-up from daily rows plus the weekly-only fields.
 */
import type { CsvCell } from './csv';
import { expectedReportingDaysBetween, formatLagosDate, saturdayOf } from '../lagosTime';
import type { GmOverview, PersonSummary } from '../services/gmReporting.service';
import type { DailyPulse } from '../services/dailyPulse.service';
import type { WeeklyReport } from '../services/weeklyReport.service';

export type ExportDataset = 'daily' | 'weekly';

export interface ExportTable {
  dataset: ExportDataset;
  title: string;
  subtitle: string;
  headers: string[];
  rows: CsvCell[][];
  /** Column widths relative to the page, used by the PDF renderer. */
  widths: number[];
}

const ROLE_LABEL: Record<string, string> = { city_admin: 'City Admin', engineer: 'Engineer' };

export function sumNumbers(values: Array<number | null | undefined>): number | null {
  const present = values.filter((v): v is number => typeof v === 'number');
  return present.length ? present.reduce((a, b) => a + b, 0) : null;
}

function text(value: string | null | undefined): CsvCell {
  return value === null || value === undefined ? '' : value;
}

function dailyTable(overview: GmOverview): ExportTable {
  const pulseByKey = new Map<string, DailyPulse>(
    overview.pulses.map((p) => [`${p.user_id}|${p.report_date}`, p]),
  );
  const headers = [
    'Reporting date (WAT)',
    'Name',
    'Role',
    'City',
    'Status',
    'Late',
    'Merchants contacted',
    'Merchants signed up',
    'Couriers contacted',
    'Couriers recruited',
    'Issues faced',
    'Worked on',
    'Challenges',
    'Last updated (UTC)',
  ];
  const rows: CsvCell[][] = [];
  for (const person of overview.people) {
    for (const day of person.coverage.days) {
      const pulse = pulseByKey.get(`${person.userId}|${day.date}`);
      rows.push([
        day.date,
        person.displayName,
        ROLE_LABEL[person.pulseRole] ?? person.pulseRole,
        text(person.city),
        day.status,
        pulse?.submitted_late ? 'Late' : '',
        pulse?.merchants_contacted ?? '',
        pulse?.merchants_signed_up ?? '',
        pulse?.couriers_contacted ?? '',
        pulse?.couriers_recruited ?? '',
        text(pulse?.issues_faced),
        text(pulse?.worked_on),
        text(pulse?.challenges),
        pulse?.updated_at ?? '',
      ]);
    }
  }
  return {
    dataset: 'daily',
    title: 'EOD Pulse: daily',
    subtitle: `${overview.filters.from} to ${overview.filters.to} (West African Time)`,
    headers,
    rows,
    widths: [9, 12, 8, 6, 8, 5, 7, 7, 7, 7, 14, 14, 14, 9],
  };
}

function personWeekRollup(
  person: PersonSummary,
  weekStart: string,
  pulses: Array<DailyPulse & { displayName: string }>,
  overview: GmOverview,
) {
  const weekEnd = saturdayOf(weekStart);
  const start = weekStart > overview.filters.from ? weekStart : overview.filters.from;
  const end = weekEnd < overview.filters.to ? weekEnd : overview.filters.to;
  const expectedDays = start <= end ? expectedReportingDaysBetween(start, end).length : 0;
  const mine = pulses.filter((p) => p.user_id === person.userId && p.report_date >= weekStart && p.report_date <= weekEnd);
  return {
    expectedDays,
    submittedDays: mine.length,
    merchants_contacted: sumNumbers(mine.map((p) => p.merchants_contacted)),
    merchants_signed_up: sumNumbers(mine.map((p) => p.merchants_signed_up)),
    couriers_contacted: sumNumbers(mine.map((p) => p.couriers_contacted)),
    couriers_recruited: sumNumbers(mine.map((p) => p.couriers_recruited)),
  };
}

const TASK_STATUS_LABEL: Record<string, string> = { done: 'Done', in_progress: 'In progress', blocked: 'Blocked' };

function taskStatusText(report: WeeklyReport | null): string {
  if (!report?.task_status?.length) return '';
  return report.task_status
    .map((t) => {
      const label = TASK_STATUS_LABEL[t.status] ?? t.status;
      return t.note ? `${t.title} [${label}: ${t.note}]` : `${t.title} [${label}]`;
    })
    .join('; ');
}

function issuesText(report: WeeklyReport | null): string {
  if (!report?.weekly_issues?.length) return '';
  return report.weekly_issues.map((i) => (i.recurring ? `${i.text} (recurring)` : i.text)).join('; ');
}

function recurringCount(report: WeeklyReport | null): number | string {
  if (!report) return '';
  return report.weekly_issues?.filter((i) => i.recurring).length ?? 0;
}

function weeklyTable(overview: GmOverview): ExportTable {
  const role = overview.filters.role;
  const engineerOnly = role === 'engineer';
  const cityOnly = role === 'city_admin';

  if (engineerOnly) {
    return engineerWeeklyTable(overview);
  }
  if (cityOnly) {
    return cityAdminWeeklyTable(overview);
  }
  // Mixed / unfiltered: keep a combined column set so both roles export in one sheet.
  return combinedWeeklyTable(overview);
}

function baseWeekRow(
  person: PersonSummary,
  week: PersonSummary['weeks'][number],
  overview: GmOverview,
): { roll: ReturnType<typeof personWeekRollup>; r: WeeklyReport | null; cells: CsvCell[] } {
  const roll = personWeekRollup(person, week.weekStart, overview.pulses, overview);
  const r = week.report;
  return {
    roll,
    r,
    cells: [
      week.weekStart,
      saturdayOf(week.weekStart),
      person.displayName,
      ROLE_LABEL[person.pulseRole] ?? person.pulseRole,
      text(person.city),
      week.status,
      r?.submitted_late ? 'Late' : '',
    ],
  };
}

function engineerWeeklyTable(overview: GmOverview): ExportTable {
  const headers = [
    'Week start (Mon, WAT)',
    'Week end (Sat, WAT)',
    'Name',
    'Role',
    'City',
    'Weekly status',
    'Late',
    'Expected days',
    'Submitted days',
    'Task status',
    'Targets and priorities for next week',
    'Sunday extras',
    'MD targets done',
    'Weekly report version',
    'Submitted at (UTC)',
  ];
  const rows: CsvCell[][] = [];
  for (const person of overview.people) {
    for (const week of person.weeks) {
      const { roll, r, cells } = baseWeekRow(person, week, overview);
      rows.push([
        ...cells,
        roll.expectedDays,
        roll.submittedDays,
        taskStatusText(r),
        text(r?.next_week_priorities),
        text(r?.sunday_extras),
        week.targets.total > 0 ? `${week.targets.done} of ${week.targets.total}` : '',
        r?.version ?? '',
        r?.submitted_at ?? '',
      ]);
    }
  }
  return {
    dataset: 'weekly',
    title: 'EOD Pulse: weekly reports (Engineer)',
    subtitle: `${overview.filters.from} to ${overview.filters.to} (West African Time)`,
    headers,
    rows,
    widths: [8, 8, 10, 8, 6, 6, 4, 5, 5, 14, 14, 10, 6, 5, 9],
  };
}

function cityAdminWeeklyTable(overview: GmOverview): ExportTable {
  const headers = [
    'Week start (Mon, WAT)',
    'Week end (Sat, WAT)',
    'Name',
    'Role',
    'City',
    'Weekly status',
    'Late',
    'Expected days',
    'Submitted days',
    'Merchants contacted',
    'Merchants signed up',
    'Couriers contacted',
    'Couriers recruited',
    'Orders completed (city)',
    'Social Media post count',
    'Social Media links',
    'Issues faced',
    'Recurring issues',
    'What I tried',
    'What worked',
    'What did not work',
    'What slowed me down',
    'Targets and priorities for next week',
    'Sunday extras',
    'MD targets done',
    'Weekly report version',
    'Submitted at (UTC)',
  ];
  const rows: CsvCell[][] = [];
  for (const person of overview.people) {
    for (const week of person.weeks) {
      const { roll, r, cells } = baseWeekRow(person, week, overview);
      rows.push([
        ...cells,
        roll.expectedDays,
        roll.submittedDays,
        roll.merchants_contacted ?? '',
        roll.merchants_signed_up ?? '',
        roll.couriers_contacted ?? '',
        roll.couriers_recruited ?? '',
        week.ordersCompleted ?? '',
        r?.social_media_post_count ?? '',
        r?.social_media_links?.length ? r.social_media_links.join(' | ') : '',
        issuesText(r),
        recurringCount(r),
        text(r?.what_i_tried),
        text(r?.what_worked),
        text(r?.what_did_not_work),
        text(r?.slowed_progress),
        text(r?.next_week_priorities),
        text(r?.sunday_extras),
        week.targets.total > 0 ? `${week.targets.done} of ${week.targets.total}` : '',
        r?.version ?? '',
        r?.submitted_at ?? '',
      ]);
    }
  }
  return {
    dataset: 'weekly',
    title: 'EOD Pulse: weekly reports (City Admin)',
    subtitle: `${overview.filters.from} to ${overview.filters.to} (West African Time)`,
    headers,
    rows,
    widths: [8, 8, 10, 8, 6, 6, 4, 5, 5, 6, 6, 6, 6, 6, 5, 10, 12, 5, 10, 10, 10, 10, 12, 8, 6, 5, 9],
  };
}

function combinedWeeklyTable(overview: GmOverview): ExportTable {
  const headers = [
    'Week start (Mon, WAT)',
    'Week end (Sat, WAT)',
    'Name',
    'Role',
    'City',
    'Weekly status',
    'Late',
    'Expected days',
    'Submitted days',
    'Merchants contacted',
    'Merchants signed up',
    'Couriers contacted',
    'Couriers recruited',
    'Orders completed (city)',
    'Social Media post count',
    'Social Media links',
    'Issues faced',
    'Recurring issues',
    'What I tried',
    'What worked',
    'What did not work',
    'What slowed me down',
    'Task status',
    'Targets and priorities for next week',
    'Sunday extras',
    'MD targets done',
    'Weekly report version',
    'Submitted at (UTC)',
  ];
  const rows: CsvCell[][] = [];
  for (const person of overview.people) {
    for (const week of person.weeks) {
      const { roll, r, cells } = baseWeekRow(person, week, overview);
      rows.push([
        ...cells,
        roll.expectedDays,
        roll.submittedDays,
        roll.merchants_contacted ?? '',
        roll.merchants_signed_up ?? '',
        roll.couriers_contacted ?? '',
        roll.couriers_recruited ?? '',
        week.ordersCompleted ?? '',
        r?.social_media_post_count ?? '',
        r?.social_media_links?.length ? r.social_media_links.join(' | ') : '',
        issuesText(r),
        recurringCount(r),
        text(r?.what_i_tried),
        text(r?.what_worked),
        text(r?.what_did_not_work),
        text(r?.slowed_progress),
        taskStatusText(r),
        text(r?.next_week_priorities),
        text(r?.sunday_extras),
        week.targets.total > 0 ? `${week.targets.done} of ${week.targets.total}` : '',
        r?.version ?? '',
        r?.submitted_at ?? '',
      ]);
    }
  }
  return {
    dataset: 'weekly',
    title: 'EOD Pulse: weekly reports',
    subtitle: `${overview.filters.from} to ${overview.filters.to} (West African Time)`,
    headers,
    rows,
    widths: [8, 8, 10, 8, 6, 6, 4, 5, 5, 6, 6, 6, 6, 6, 5, 10, 12, 5, 10, 10, 10, 10, 12, 12, 8, 6, 5, 9],
  };
}

export function buildExportTable(overview: GmOverview, dataset: ExportDataset): ExportTable {
  const table = dataset === 'weekly' ? weeklyTable(overview) : dailyTable(overview);
  return { ...table, subtitle: `${table.subtitle}, as at ${formatLagosDate(overview.today)}` };
}
