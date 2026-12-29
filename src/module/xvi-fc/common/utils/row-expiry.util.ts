/**
 * Elected Body term expiry (formjson `claimEligibility.evaluator.config.rowExpiry`).
 * Expiry never changes row data: it is a computed state, measured in IST calendar days.
 * - ENDED: the end date is before today (the end day itself still counts).
 * - FLAGGED: not ended, but the end date is before the cutoff (today + `flagWithin`, or a date the reviewer picks).
 * - OK: ends on or after the cutoff. NA: the row's status is not checked (e.g. Not Constituted), or the row's
 *   workflow status is in `skipRowStatuses` (by default 5 and 7: claimed in a letter the SO approved).
 */
import { FORM_STATUS } from 'src/common/constants/form-status.constants';

export type DurationUnit = 'd' | 'w' | 'm' | 'y';

export interface DurationToken {
  amount: number;
  unit: DurationUnit;
}

export type RowExpiryState = 'ENDED' | 'FLAGGED' | 'OK' | 'NA';

export interface RowExpiryPolicy {
  dateField: string;
  appliesToValues: unknown[];
  /** ENDED rows fail claim eligibility. */
  excludeEnded: boolean;
  flagWithin: string;
  filterWindows: string[];
  /** Workflow statuses (`rowStatus`) whose term is no longer checked: no flag, no block. */
  skipRowStatuses: number[];
}

export interface RowExpiryWindow {
  /** IST calendar day, as UTC midnight. */
  today: Date;
  /** Exclusive: an end date before this is flagged. */
  cutoff: Date;
}

export interface RowExpiryClassification {
  state: RowExpiryState;
  /** YYYY-MM-DD; null when the date is missing or unreadable. */
  expiresOn: string | null;
  /** Days from today to the end date (negative once ended); null without a date. */
  daysLeft: number | null;
}

export const DEFAULT_FLAG_WITHIN = '1w';
export const DEFAULT_FILTER_WINDOWS = ['1w', '1m', '3m', '6m', '1y'];
/** After the SO approves the claim letter: the claim is settled, the term was checked as of its submit day. */
export const DEFAULT_SKIP_ROW_STATUSES: readonly number[] = [
  FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
  FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
];
const MAX_SKIP_ROW_STATUSES = 20;
const MAX_FILTER_WINDOWS = 8;
const DURATION_TOKEN = /^([1-9]\d{0,3})([dwmy])$/;
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "1w" -> { 1, 'w' }; null for anything else. `m` is calendar months, never minutes. */
export function parseDurationToken(token: unknown): DurationToken | null {
  if (typeof token !== 'string') return null;
  const match = DURATION_TOKEN.exec(token.trim());
  return match ? { amount: Number(match[1]), unit: match[2] as DurationUnit } : null;
}

/** Adds in UTC. Months and years clamp to the month's last day (31 Jan + 1m = 28/29 Feb). */
export function addDuration(day: Date, duration: DurationToken): Date {
  if (duration.unit === 'd' || duration.unit === 'w') {
    const days = duration.unit === 'w' ? duration.amount * 7 : duration.amount;
    return new Date(day.getTime() + days * DAY_MS);
  }
  const months = duration.unit === 'y' ? duration.amount * 12 : duration.amount;
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day.getUTCDate(), lastDay)));
}

/** The IST calendar day of `at`, as UTC midnight. */
export function istDay(at: Date = new Date()): Date {
  const shifted = new Date(at.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()));
}

/** A stored date (Date or string; the field is Mixed) as its calendar day. "YYYY-MM-DD" is read as that day;
 *  anything else by its IST day, so both UTC-midnight and IST-midnight writes land on the picked day. */
export function toCalendarDay(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : istDay(value);
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  if (ISO_DAY.test(text)) {
    const day = new Date(`${text}T00:00:00.000Z`);
    return Number.isNaN(day.getTime()) ? null : day;
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : istDay(parsed);
}

export function toIsoDay(day: Date): string {
  return day.toISOString().slice(0, 10);
}

/** "2026-12-20" -> "20 Dec 2026"; null when unreadable. */
export function formatExpiryDay(isoDay: string | null | undefined): string | null {
  if (!isoDay || !ISO_DAY.test(isoDay)) return null;
  const [y, m, d] = isoDay.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
}

/** Strict check for the formjson save (400 on any message). An absent block is valid. */
export function validateRowExpiryConfig(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['rowExpiry must be an object'];
  const cfg = raw as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof cfg['dateField'] !== 'string' || !cfg['dateField'].trim() || cfg['dateField'].includes('$')) {
    errors.push('rowExpiry.dateField must be a field name');
  }
  const values = cfg['appliesToValues'];
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    !values.every((v) => ['string', 'number', 'boolean'].includes(typeof v))
  ) {
    errors.push('rowExpiry.appliesToValues must be a non-empty list of strings, numbers or booleans');
  }
  if (cfg['excludeEnded'] !== undefined && typeof cfg['excludeEnded'] !== 'boolean') {
    errors.push('rowExpiry.excludeEnded must be true or false');
  }
  if (cfg['flagWithin'] !== undefined && !parseDurationToken(cfg['flagWithin'])) {
    errors.push('rowExpiry.flagWithin must be a token like 1d, 1w, 1m or 1y');
  }
  const windows = cfg['filterWindows'];
  if (windows !== undefined) {
    if (
      !Array.isArray(windows) ||
      windows.length === 0 ||
      windows.length > MAX_FILTER_WINDOWS ||
      !windows.every((w) => parseDurationToken(w))
    ) {
      errors.push(`rowExpiry.filterWindows must list 1-${MAX_FILTER_WINDOWS} tokens like 1w, 1m, 1y`);
    }
  }
  if (cfg['skipRowStatuses'] !== undefined && !isStatusList(cfg['skipRowStatuses'])) {
    errors.push(`rowExpiry.skipRowStatuses must list 0-${MAX_SKIP_ROW_STATUSES} form status numbers, e.g. [5, 7]`);
  }
  return errors;
}

function isStatusList(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SKIP_ROW_STATUSES &&
    value.every((s) => typeof s === 'number' && Number.isInteger(s) && s >= 0)
  );
}

/** Lenient read for runtime: null when the block is absent or unusable; bad optional parts fall back. */
export function parseRowExpiryConfig(raw: unknown, warn?: (message: string) => void): RowExpiryPolicy | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    warn?.('rowExpiry ignored: not an object');
    return null;
  }
  const cfg = raw as Record<string, unknown>;
  const dateField = typeof cfg['dateField'] === 'string' ? cfg['dateField'].trim() : '';
  const appliesToValues = Array.isArray(cfg['appliesToValues']) ? cfg['appliesToValues'] : [];
  if (!dateField || dateField.includes('$') || appliesToValues.length === 0) {
    warn?.('rowExpiry ignored: dateField or appliesToValues missing');
    return null;
  }
  let flagWithin = DEFAULT_FLAG_WITHIN;
  if (cfg['flagWithin'] !== undefined) {
    if (parseDurationToken(cfg['flagWithin'])) flagWithin = String(cfg['flagWithin']).trim();
    else warn?.(`rowExpiry.flagWithin "${String(cfg['flagWithin'])}" is not a token; using ${DEFAULT_FLAG_WITHIN}`);
  }
  let skipRowStatuses = [...DEFAULT_SKIP_ROW_STATUSES];
  if (cfg['skipRowStatuses'] !== undefined) {
    if (isStatusList(cfg['skipRowStatuses'])) skipRowStatuses = [...new Set(cfg['skipRowStatuses'])];
    else warn?.(`rowExpiry.skipRowStatuses is not a list of statuses; using [${DEFAULT_SKIP_ROW_STATUSES.join(', ')}]`);
  }
  const rawWindows = Array.isArray(cfg['filterWindows']) ? cfg['filterWindows'] : [];
  const windows = rawWindows
    .filter((w) => parseDurationToken(w))
    .map((w) => String(w).trim())
    .slice(0, MAX_FILTER_WINDOWS);
  return {
    dateField,
    appliesToValues,
    excludeEnded: cfg['excludeEnded'] === true,
    flagWithin,
    filterWindows: windows.length ? windows : [...DEFAULT_FILTER_WINDOWS],
    skipRowStatuses,
  };
}

/** Today (IST) and the cutoff. `cutoff` overrides the policy's `flagWithin` (a reviewer's picked date). */
export function resolveExpiryWindow(
  policy: Pick<RowExpiryPolicy, 'flagWithin'> | null,
  options: { asOf?: Date; cutoff?: Date | null } = {},
): RowExpiryWindow {
  const today = istDay(options.asOf ?? new Date());
  if (options.cutoff) return { today, cutoff: toCalendarDay(options.cutoff) ?? today };
  const duration = parseDurationToken(policy?.flagWithin ?? DEFAULT_FLAG_WITHIN) ?? { amount: 1, unit: 'w' };
  return { today, cutoff: addDuration(today, duration) };
}

/** The parts of a policy that decide which rows are checked. */
export type RowExpiryTerm = Pick<RowExpiryPolicy, 'appliesToValues'> &
  Partial<Pick<RowExpiryPolicy, 'skipRowStatuses'>>;

/** Classifies one row. A checked row with no readable end date counts as ENDED. */
export function classifyRowExpiry(
  statusValue: unknown,
  dateValue: unknown,
  policy: RowExpiryTerm,
  window: RowExpiryWindow,
  rowStatus?: unknown,
): RowExpiryClassification {
  if (!policy.appliesToValues.some((v) => v === statusValue) || isSkippedRowStatus(policy, rowStatus)) {
    return { state: 'NA', expiresOn: null, daysLeft: null };
  }
  const day = toCalendarDay(dateValue);
  if (!day) return { state: 'ENDED', expiresOn: null, daysLeft: null };
  const daysLeft = Math.round((day.getTime() - window.today.getTime()) / DAY_MS);
  const state: RowExpiryState = day < window.today ? 'ENDED' : day < window.cutoff ? 'FLAGGED' : 'OK';
  return { state, expiresOn: toIsoDay(day), daysLeft };
}

/** True when the row's workflow status is one the policy no longer checks. */
export function isSkippedRowStatus(
  policy: Partial<Pick<RowExpiryPolicy, 'skipRowStatuses'>>,
  rowStatus: unknown,
): boolean {
  return typeof rowStatus === 'number' && (policy.skipRowStatuses ?? []).includes(rowStatus);
}

/** A Mongo filter for checked rows whose end date is before `before` (missing dates included). */
export function buildExpiryBeforeFilter(
  policy: Pick<RowExpiryPolicy, 'dateField'> & RowExpiryTerm,
  statusField: string,
  before: Date,
  rowStatusField = 'rowStatus',
): Record<string, unknown> {
  // Stored dates sit at UTC midnight (or IST midnight, 18:30 UTC the day before): shift back 5.5h so
  // an IST-midnight write of `before` itself is not counted.
  const bound = new Date(before.getTime() - IST_OFFSET_MS);
  const skip = policy.skipRowStatuses ?? [];
  return {
    [statusField]: { $in: policy.appliesToValues },
    ...(skip.length ? { [rowStatusField]: { $nin: skip } } : {}),
    $or: [{ [policy.dateField]: { $lt: bound } }, { [policy.dateField]: null }, { [policy.dateField]: '' }],
  };
}

/** The `rowExpiry` policy of a formjson's `claimEligibility`, or null when it has none. */
export function readRowExpiryPolicy(
  claimEligibility: { evaluator?: { config?: Record<string, unknown> } } | null | undefined,
  warn?: (message: string) => void,
): RowExpiryPolicy | null {
  return parseRowExpiryConfig(claimEligibility?.evaluator?.config?.['rowExpiry'], warn);
}

/** True when the policy blocks ended terms and this row's term has ended (IST day of `asOf`, default now). */
export function isEndedTermBlocked(
  policy: RowExpiryPolicy | null,
  statusValue: unknown,
  dateValue: unknown,
  asOf?: Date,
  rowStatus?: unknown,
): boolean {
  if (!policy?.excludeEnded) return false;
  const window = resolveExpiryWindow(policy, { asOf });
  return classifyRowExpiry(statusValue, dateValue, policy, window, rowStatus).state === 'ENDED';
}

/** "Expired (20 Dec 2026)", or "Expired" without a date: an ended term on read-only screens and the annexure. */
export function expiredLabel(expiresOn: string | null): string {
  const day = formatExpiryDay(expiresOn);
  return day ? `Expired (${day})` : 'Expired';
}

/** What a screen needs to show and pick the cutoff: all days are YYYY-MM-DD. */
export interface RowExpiryView {
  today: string;
  /** The cutoff in use: the one picked, else `defaultCutoff`. */
  cutoff: string;
  /** today + `flagWithin`. */
  defaultCutoff: string;
  flagWithin: string;
  filterWindows: string[];
  /** Ended terms can't be claimed (`excludeEnded`). */
  blocksEnded: boolean;
}

/** The window for a screen: today (IST), the default cutoff, and the one picked ("YYYY-MM-DD", ignored when unreadable;
 *  raised to today when earlier, see `pickedCutoffDay`). */
export function resolveScreenExpiryWindow(
  policy: RowExpiryPolicy | null,
  picked?: string | null,
): { window: RowExpiryWindow; view: RowExpiryView } {
  const byDefault = resolveExpiryWindow(policy);
  const pickedDay = picked ? pickedCutoffDay(picked, byDefault.today) : null;
  const window = { today: byDefault.today, cutoff: pickedDay ?? byDefault.cutoff };
  return {
    window,
    view: {
      today: toIsoDay(window.today),
      cutoff: toIsoDay(window.cutoff),
      defaultCutoff: toIsoDay(byDefault.cutoff),
      flagWithin: policy?.flagWithin ?? DEFAULT_FLAG_WITHIN,
      filterWindows: policy?.filterWindows ?? [...DEFAULT_FILTER_WINDOWS],
      blocksEnded: policy?.excludeEnded ?? false,
    },
  };
}

/** ENDED / FLAGGED only (what a screen marks); null otherwise. */
export function flaggedExpiry(classification: RowExpiryClassification): RowExpiryClassification | null {
  return classification.state === 'ENDED' || classification.state === 'FLAGGED' ? classification : null;
}

/** "YYYY-MM-DD" as that day, or null when it is not a real calendar day (2027-02-30, 2026-99-99). */
export function parseIsoCalendarDay(text: string): Date | null {
  if (!ISO_DAY.test(text)) return null;
  const day = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && toIsoDay(day) === text ? day : null;
}

/** A picked cutoff, raised to today when earlier: a term that has already ended is always flagged, so a past cutoff
 *  would hide rows the screen still marks. Null when `picked` is not a real day. */
export function pickedCutoffDay(picked: string, today: Date): Date | null {
  const day = parseIsoCalendarDay(picked.trim());
  if (!day) return null;
  return day < today ? today : day;
}
