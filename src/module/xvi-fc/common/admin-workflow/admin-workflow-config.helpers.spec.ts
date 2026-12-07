import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { findAdminWorkflowShapeIssues, parseActions, parseStatusLabels } from './admin-workflow-config.helpers';
import type { AdminActionLimits } from './admin-workflow.types';

const SLB_LIMITS: AdminActionLimits = {
  RETURN_TO_ULB: {
    fromStatuses: [FORM_STATUS.APPROVED_BY_STATE],
    toStatuses: [FORM_STATUS.RETURNED_BY_STATE],
  },
};

const returnAction = (overrides: Record<string, unknown> = {}) => ({
  action: 'RETURN_TO_ULB',
  label: 'Return to ULB',
  fromStatuses: [8],
  toStatus: 4,
  remark: { label: 'Remark for the ULB', minLength: 10, maxLength: 200 },
  requestedBy: { label: 'Requested by', minLength: 3, maxLength: 200 },
  ...overrides,
});

describe('parseStatusLabels', () => {
  it('keeps valid overrides keyed by status number', () => {
    expect(parseStatusLabels({ statusLabels: { '4': ' Returned ' } })).toEqual({
      value: { 4: 'Returned' },
      issues: [],
    });
  });

  it('drops unknown statuses, the log-only UNDO marker and empty labels', () => {
    const { value, issues } = parseStatusLabels({ statusLabels: { '99': 'X', '10': 'Undo', '4': '' } });
    expect(value).toEqual({});
    expect(issues).toHaveLength(3);
  });

  it('is empty without config', () => {
    expect(parseStatusLabels(null)).toEqual({ value: {}, issues: [] });
    expect(parseStatusLabels({})).toEqual({ value: {}, issues: [] });
  });
});

describe('parseActions with an adapter limit', () => {
  it('keeps a valid action with trimmed text and defaults', () => {
    const { value, issues } = parseActions({ actions: [returnAction({ confirmText: ' Sure? ' })] }, SLB_LIMITS);
    expect(issues).toEqual([]);
    expect(value).toEqual([
      {
        action: 'RETURN_TO_ULB',
        label: 'Return to ULB',
        fromStatuses: [8],
        toStatus: 4,
        confirmText: 'Sure?',
        remark: { label: 'Remark for the ULB', minLength: 10, maxLength: 200 },
        requestedBy: { label: 'Requested by', minLength: 3, maxLength: 200 },
        notifyUlb: true,
      },
    ]);
  });

  it('never lets config pull a form out of MoHUA review: a From the adapter forbids is dropped', () => {
    const { value, issues } = parseActions({ actions: [returnAction({ fromStatuses: [8, 7, 5] })] }, SLB_LIMITS);
    expect(value[0].fromStatuses).toEqual([8]);
    expect(issues[0]).toContain('7, 5 dropped');
  });

  it('skips the action when no allowed From is left', () => {
    const { value, issues } = parseActions({ actions: [returnAction({ fromStatuses: [7] })] }, SLB_LIMITS);
    expect(value).toEqual([]);
    expect(issues.some((i) => i.includes('no allowed fromStatuses'))).toBe(true);
  });

  it('skips a To the adapter does not allow', () => {
    const { value } = parseActions({ actions: [returnAction({ toStatus: FORM_STATUS.NOT_STARTED })] }, SLB_LIMITS);
    expect(value).toEqual([]);
  });

  it('skips an action type the form has no limit for, and unknown types', () => {
    expect(parseActions({ actions: [returnAction()] }, {}).value).toEqual([]);
    expect(parseActions({ actions: [returnAction({ action: 'SET_ANY_STATUS' })] }, SLB_LIMITS).value).toEqual([]);
  });

  it('leaves out a valid inactive entry without an issue, and keeps only the first active duplicate', () => {
    const { value, issues } = parseActions(
      {
        actions: [
          returnAction({ isActive: false }),
          returnAction({ label: 'First' }),
          returnAction({ label: 'Second' }),
        ],
      },
      SLB_LIMITS,
    );
    expect(value.map((a) => a.label)).toEqual(['First']);
    expect(issues).toEqual(['actions[2] skipped: duplicate action "RETURN_TO_ULB"']);
  });

  it('still reports a broken inactive entry, so it is caught before anyone switches it on', () => {
    const { value, issues } = parseActions(
      { actions: [returnAction({ isActive: false, toStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA })] },
      SLB_LIMITS,
    );
    expect(value).toEqual([]);
    expect(issues).toEqual(['actions[0] skipped: toStatus 5 is not allowed for this form']);
  });

  it('rejects an isActive that is not a boolean', () => {
    const { value, issues } = parseActions({ actions: [returnAction({ isActive: 'no' })] }, SLB_LIMITS);
    expect(value).toEqual([]);
    expect(issues).toEqual(['actions[0] skipped: isActive must be true or false']);
  });

  it('rejects an explicit null isActive or notifyUlb instead of reading it as true', () => {
    expect(parseActions({ actions: [returnAction({ isActive: null })] }, SLB_LIMITS)).toEqual({
      value: [],
      issues: ['actions[0] skipped: isActive must be true or false'],
    });
    expect(parseActions({ actions: [returnAction({ notifyUlb: null })] }, SLB_LIMITS)).toEqual({
      value: [],
      issues: ['actions[0] skipped: notifyUlb must be true or false'],
    });
  });

  it('rejects bad text rules and defaults the remark rule when it is left out', () => {
    expect(
      parseActions({ actions: [returnAction({ remark: { minLength: 0, maxLength: 10 } })] }, SLB_LIMITS).value,
    ).toEqual([]);
    expect(
      parseActions({ actions: [returnAction({ remark: { minLength: 50, maxLength: 10 } })] }, SLB_LIMITS).value,
    ).toEqual([]);
    expect(
      parseActions({ actions: [returnAction({ remark: { minLength: 1, maxLength: 5000 } })] }, SLB_LIMITS).value,
    ).toEqual([]);

    const { value } = parseActions({ actions: [returnAction({ remark: undefined, requestedBy: null })] }, SLB_LIMITS);
    expect(value[0].remark).toEqual({ label: 'Remark', minLength: 10, maxLength: 200 });
    expect(value[0].requestedBy).toBeNull();
  });

  it('rejects a To that is also a From', () => {
    expect(
      parseActions(
        { actions: [returnAction({ toStatus: 8 })] },
        { RETURN_TO_ULB: { fromStatuses: [8], toStatuses: [8] } },
      ).value,
    ).toEqual([]);
  });
});

describe('findAdminWorkflowShapeIssues (formjson DTO)', () => {
  it('accepts a valid block and nothing', () => {
    expect(findAdminWorkflowShapeIssues({ statusLabels: { 4: 'Returned' }, actions: [returnAction()] })).toEqual([]);
    expect(findAdminWorkflowShapeIssues(undefined)).toEqual([]);
  });

  it('reports shape problems, in inactive entries too', () => {
    const issues = findAdminWorkflowShapeIssues({ statusLabels: { 99: 'X' }, actions: [returnAction({ label: '' })] });
    expect(issues).toHaveLength(2);
    expect(findAdminWorkflowShapeIssues({ actions: [returnAction({ isActive: false, label: '' })] })).toHaveLength(1);
    expect(findAdminWorkflowShapeIssues('nope')).toEqual(['adminWorkflow must be an object']);
  });

  it("does not know a form's From/To limits: those are applied when read", () => {
    expect(findAdminWorkflowShapeIssues({ actions: [returnAction({ toStatus: 5 })] })).toEqual([]);
  });
});
