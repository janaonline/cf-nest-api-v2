import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import {
  ADMIN_FORM_ACTION_TYPES,
  type AdminActionLimits,
  type AdminActionTextRule,
  type AdminFormActionType,
  type AdminWorkflowAction,
} from './admin-workflow.types';

/** Real statuses only: NO_STATUS and the log-only UNDO marker can never be a form's status. */
const VALID_STATUSES: ReadonlySet<number> = new Set(
  Object.values(FORM_STATUS).filter((s) => s !== FORM_STATUS.NO_STATUS && s !== FORM_STATUS.UNDO),
);
const ACTION_TYPES: ReadonlySet<string> = new Set(ADMIN_FORM_ACTION_TYPES);

export const ADMIN_TEXT_MAX_LENGTH = 2000;
const LABEL_MAX_LENGTH = 60;
const STATUS_LABEL_MAX_LENGTH = 40;
const CONFIRM_TEXT_MAX_LENGTH = 300;
const DEFAULT_REMARK_RULE: AdminActionTextRule = { label: 'Remark', minLength: 10, maxLength: 200 };

export interface ParseResult<T> {
  value: T;
  issues: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const isStatus = (v: unknown): v is number => typeof v === 'number' && VALID_STATUSES.has(v);

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function parseTextRule(raw: unknown, fallbackLabel: string): AdminActionTextRule | null {
  if (!isObject(raw)) return null;
  const { minLength, maxLength } = raw;
  if (!Number.isInteger(minLength) || !Number.isInteger(maxLength)) return null;
  const min = minLength as number;
  const max = maxLength as number;
  if (min < 1 || max > ADMIN_TEXT_MAX_LENGTH || min > max) return null;
  const label = raw['label'] === undefined ? fallbackLabel : cleanText(raw['label'], LABEL_MAX_LENGTH);
  return label ? { label, minLength: min, maxLength: max } : null;
}

/** `adminWorkflow.statusLabels`: `{ "<status>": "<label>" }`. Bad entries are dropped. */
export function parseStatusLabels(raw: unknown): ParseResult<Record<number, string>> {
  const value: Record<number, string> = {};
  const issues: string[] = [];
  const labels = isObject(raw) ? raw['statusLabels'] : undefined;
  if (labels === undefined) return { value, issues };
  if (!isObject(labels)) return { value, issues: ['statusLabels must be an object'] };

  for (const [key, label] of Object.entries(labels)) {
    const status = Number(key);
    const text = cleanText(label, STATUS_LABEL_MAX_LENGTH);
    if (!isStatus(status) || !text) {
      issues.push(`statusLabels.${key} skipped (unknown status or label not 1-${STATUS_LABEL_MAX_LENGTH} characters)`);
      continue;
    }
    value[status] = text;
  }
  return { value, issues };
}

/**
 * `adminWorkflow.actions[]`. With `limits` (an adapter's), fromStatuses are cut down to what the adapter
 * allows and toStatus must be allowed; without, only the shape is checked (the formjson DTO uses that).
 * Inactive entries are checked too, so a broken one is reported before anyone switches it on.
 */
export function parseActions(raw: unknown, limits?: AdminActionLimits): ParseResult<AdminWorkflowAction[]> {
  const value: AdminWorkflowAction[] = [];
  const issues: string[] = [];
  const entries = isObject(raw) ? raw['actions'] : undefined;
  if (entries === undefined) return { value, issues };
  if (!Array.isArray(entries)) return { value, issues: ['actions must be an array'] };

  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const skip = (reason: string) => issues.push(`actions[${index}] skipped: ${reason}`);
    if (!isObject(entry)) return skip('not an object');
    // Defaults only when absent: an explicit null is a broken entry, not "on".
    const isActive = entry['isActive'] === undefined ? true : entry['isActive'];
    if (typeof isActive !== 'boolean') return skip('isActive must be true or false');

    const type = entry['action'];
    if (typeof type !== 'string' || !ACTION_TYPES.has(type)) return skip(`unknown action "${String(type)}"`);
    const action = type as AdminFormActionType;

    const label = cleanText(entry['label'], LABEL_MAX_LENGTH);
    if (!label) return skip(`label must be 1-${LABEL_MAX_LENGTH} characters`);

    const rawFrom = entry['fromStatuses'];
    if (!Array.isArray(rawFrom) || !rawFrom.length || !rawFrom.every(isStatus)) {
      return skip('fromStatuses must be a non-empty list of form statuses');
    }
    const toStatus = entry['toStatus'];
    if (!isStatus(toStatus)) return skip('toStatus must be a form status');

    let fromStatuses = [...new Set(rawFrom)];
    if (limits) {
      const limit = limits[action];
      if (!limit) return skip(`this form does not support "${action}"`);
      const allowed = new Set(limit.fromStatuses);
      const kept = fromStatuses.filter((s) => allowed.has(s));
      if (kept.length < fromStatuses.length) {
        issues.push(
          `actions[${index}] fromStatuses ${fromStatuses.filter((s) => !allowed.has(s)).join(', ')} dropped (not allowed for this form)`,
        );
      }
      if (!kept.length) return skip('no allowed fromStatuses left');
      if (!limit.toStatuses.includes(toStatus)) return skip(`toStatus ${toStatus} is not allowed for this form`);
      fromStatuses = kept;
    }
    if (fromStatuses.includes(toStatus)) return skip('toStatus must differ from every fromStatus');

    const remark = entry['remark'] === undefined ? DEFAULT_REMARK_RULE : parseTextRule(entry['remark'], 'Remark');
    if (!remark) return skip(`remark needs integer minLength >= 1 and maxLength <= ${ADMIN_TEXT_MAX_LENGTH}`);

    const rawRequestedBy = entry['requestedBy'];
    const requestedBy = rawRequestedBy == null ? null : parseTextRule(rawRequestedBy, 'Requested by');
    if (rawRequestedBy != null && !requestedBy) return skip('requestedBy rule is invalid');

    const rawConfirm = entry['confirmText'];
    const confirmText = rawConfirm == null ? null : cleanText(rawConfirm, CONFIRM_TEXT_MAX_LENGTH);
    if (rawConfirm != null && !confirmText) return skip(`confirmText must be 1-${CONFIRM_TEXT_MAX_LENGTH} characters`);

    const notifyUlb = entry['notifyUlb'] === undefined ? true : entry['notifyUlb'];
    if (typeof notifyUlb !== 'boolean') return skip('notifyUlb must be true or false');

    if (!isActive) return;
    if (seen.has(type)) return skip(`duplicate action "${type}"`);
    seen.add(type);
    value.push({ action, label, fromStatuses, toStatus, confirmText, remark, requestedBy, notifyUlb });
  });
  return { value, issues };
}

/**
 * Shape-only check for the formjson DTO. Each form's From/To limits are not known here: an entry outside them still
 * saves, and is logged and skipped when read.
 */
export function findAdminWorkflowShapeIssues(raw: unknown): string[] {
  if (raw == null) return [];
  if (!isObject(raw)) return ['adminWorkflow must be an object'];
  return [...parseStatusLabels(raw).issues, ...parseActions(raw).issues];
}
