import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { ULB_VISIBLE_STATE_FORM_STATUSES, UlbStateConditions, UlbStateConditionsService } from './ulb-state-conditions.service';

/** `Model.findOne(...).select().lean().exec()` chain. */
function q<T>(result: T) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'lean']) chain[m] = jest.fn().mockReturnValue(chain);
  chain['exec'] = jest.fn().mockResolvedValue(result);
  return chain;
}

const stateId = new Types.ObjectId();
const ulbId = new Types.ObjectId();
const yearId = new Types.ObjectId();
const formId = new Types.ObjectId();

/** The four per-condition entries, without `ineligibleForms`. */
const conditionsOf = (r: UlbStateConditions) => [r.sfcStatus, r.electedBody, r.devolution, r.fcUnspent];

describe('UlbStateConditionsService', () => {
  let sfcModel: { findOne: jest.Mock };
  let ebForm: { findOne: jest.Mock };
  let ebRow: { findOne: jest.Mock };
  let dfForm: { findOne: jest.Mock };
  let dfRow: { findOne: jest.Mock };
  let unspentForm: { findOne: jest.Mock };
  let unspentRow: { findOne: jest.Mock };
  let gtcForm: { findOne: jest.Mock };
  let formJson: { findActiveByDesignYearAndFormId: jest.Mock };
  let exemptions: { resolveDiscretionary: jest.Mock };
  let service: UlbStateConditionsService;

  const form = (currentFormStatus: number) => q({ _id: formId, currentFormStatus, activeDatasetVersion: 3 });
  /** The FC Unspent form at 5, on the Yes-branch (the State declared an unspent balance) or the nil declaration. */
  const unspentDeclared = (isFcUnspent: boolean) =>
    unspentForm.findOne.mockReturnValue(q({ _id: formId, currentFormStatus: 5, isFcUnspent }));

  /** Puts all five State forms at `status` (SFC with an answer). */
  const allAt = (status: number) => {
    sfcModel.findOne.mockReturnValue(q({ currentFormStatus: status, data: { isActiveSfc: 'yes' } }));
    ebForm.findOne.mockReturnValue(form(status));
    dfForm.findOne.mockReturnValue(form(status));
    unspentForm.findOne.mockReturnValue(form(status));
    gtcForm.findOne.mockReturnValue(form(status));
  };

  beforeEach(() => {
    sfcModel = { findOne: jest.fn().mockReturnValue(q(null)) };
    ebForm = { findOne: jest.fn().mockReturnValue(q(null)) };
    ebRow = { findOne: jest.fn().mockReturnValue(q(null)) };
    dfForm = { findOne: jest.fn().mockReturnValue(q(null)) };
    dfRow = { findOne: jest.fn().mockReturnValue(q(null)) };
    unspentForm = { findOne: jest.fn().mockReturnValue(q(null)) };
    unspentRow = { findOne: jest.fn().mockReturnValue(q(null)) };
    gtcForm = { findOne: jest.fn().mockReturnValue(q(null)) };
    formJson = {
      findActiveByDesignYearAndFormId: jest.fn().mockResolvedValue({
        data: [{ key: 'isActiveSfc', options: [{ id: 'yes', label: 'Yes' }] }],
      }),
    };
    exemptions = { resolveDiscretionary: jest.fn().mockResolvedValue(null) };
    service = new UlbStateConditionsService(
      sfcModel as never,
      ebForm as never,
      ebRow as never,
      dfForm as never,
      dfRow as never,
      unspentForm as never,
      unspentRow as never,
      gtcForm as never,
      formJson as never,
      exemptions as never,
    );
  });

  it('counts a State form as approved by PMU at 15 (with the SO), 5 (MoHUA review) and 7 (acknowledged) only', () => {
    expect(ULB_VISIBLE_STATE_FORM_STATUSES).toEqual([
      FORM_STATUS.UNDER_REVIEW_BY_SO,
      FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
      FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
    ]);
  });

  it('is not visible, and reads no rows, when no State form exists yet', async () => {
    const result = await service.resolve(stateId, ulbId, yearId);

    for (const key of ['sfcStatus', 'electedBody', 'devolution', 'fcUnspent'] as const) {
      expect(result[key]).toMatchObject({ visible: false, value: null, amount: null });
    }
    expect(ebRow.findOne).not.toHaveBeenCalled();
    expect(dfRow.findOne).not.toHaveBeenCalled();
    expect(unspentRow.findOne).not.toHaveBeenCalled();
  });

  it.each([FORM_STATUS.IN_PROGRESS, FORM_STATUS.UNDER_REVIEW_BY_PMU, FORM_STATUS.RETURNED_BY_PMU])(
    'withholds every value while the forms are at status %i (not yet approved by PMU)',
    async (status) => {
      allAt(status);

      const result = await service.resolve(stateId, ulbId, yearId);

      expect(conditionsOf(result).every((c) => !c.visible && c.value === null && c.amount === null)).toBe(true);
      expect(ebRow.findOne).not.toHaveBeenCalled();
      expect(dfRow.findOne).not.toHaveBeenCalled();
      expect(unspentRow.findOne).not.toHaveBeenCalled();
    },
  );

  it.each([
    FORM_STATUS.UNDER_REVIEW_BY_SO,
    FORM_STATUS.UNDER_REVIEW_BY_MOHUA,
    FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA,
  ])('is visible once all five forms are at status %i', async (status) => {
    allAt(status);

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(conditionsOf(result).every((c) => c.visible)).toBe(true);
  });

  it('withholds everything while even one form (here GTC) is still with PMU', async () => {
    allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
    gtcForm.findOne.mockReturnValue(form(FORM_STATUS.UNDER_REVIEW_BY_PMU));

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(conditionsOf(result).every((c) => !c.visible)).toBe(true);
    expect(ebRow.findOne).not.toHaveBeenCalled();
  });

  it("returns each State-filed value once all are approved, reading only this ULB's row", async () => {
    allAt(5);
    unspentDeclared(true);
    ebRow.findOne.mockReturnValue(q({ electedBodyStatus: 'Elected body in place' }));
    dfRow.findOne.mockReturnValue(q({ totalGrantAllocation: 1234567 }));
    unspentRow.findOne.mockReturnValue(q({ unspentAmount: 250000 }));

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(result.sfcStatus).toMatchObject({ visible: true, value: 'Yes' });
    expect(result.electedBody).toMatchObject({ visible: true, value: 'Elected body in place' });
    expect(result.devolution).toMatchObject({ visible: true, amount: 1234567 });
    // Only whether this ULB has an unspent balance, never the amount.
    expect(result.fcUnspent).toMatchObject({ visible: true, value: 'Yes', amount: null });
    for (const row of [ebRow, dfRow, unspentRow]) {
      expect(row.findOne).toHaveBeenCalledWith(expect.objectContaining({ form: formId, ulbId }));
    }
    expect(ebRow.findOne).toHaveBeenCalledWith(expect.objectContaining({ datasetVersion: 3 }));
  });

  it('shows an ended Elected Body term as "Expired (date)"', async () => {
    allAt(5);
    formJson.findActiveByDesignYearAndFormId.mockResolvedValue({
      data: [],
      claimEligibility: {
        evaluator: { config: { rowExpiry: { dateField: 'dateOfExpiry', appliesToValues: ['Constituted'] } } },
      },
    });
    ebRow.findOne.mockReturnValue(
      q({ electedBodyStatus: 'Constituted', dateOfExpiry: new Date('2020-01-31T00:00:00.000Z') }),
    );

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(result.electedBody).toMatchObject({ visible: true, value: 'Expired (31 Jan 2020)' });
  });

  it('lets a whole-State SFC exemption stand in for SFC, shown as "Exempted"', async () => {
    allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
    sfcModel.findOne.mockReturnValue(q(null));
    exemptions.resolveDiscretionary.mockResolvedValue({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA });

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(result.sfcStatus).toMatchObject({ visible: true, value: 'Exempted' });
    expect(result.electedBody.visible).toBe(true);
  });

  it("is visible but empty when the State's form has no row for this ULB (FC Unspent reads No)", async () => {
    allAt(5);
    unspentDeclared(true);

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(result.electedBody).toMatchObject({ visible: true, value: null });
    expect(result.devolution).toMatchObject({ visible: true, amount: null });
    expect(result.fcUnspent).toMatchObject({ visible: true, value: 'No', amount: null });
  });

  it("reads FC Unspent as No for an amount of 0 on this ULB's row", async () => {
    allAt(5);
    unspentDeclared(true);
    unspentRow.findOne.mockReturnValue(q({ unspentAmount: 0 }));

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(result.fcUnspent).toMatchObject({ visible: true, value: 'No', amount: null });
  });

  it("reads FC Unspent as No on the State's nil declaration, without looking up any row", async () => {
    allAt(5);
    unspentDeclared(false);

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(result.fcUnspent).toMatchObject({ visible: true, value: 'No', amount: null });
    expect(unspentRow.findOne).not.toHaveBeenCalled();
  });

  it('falls back to the stored SFC answer when its label config is unavailable', async () => {
    allAt(5);
    formJson.findActiveByDesignYearAndFormId.mockRejectedValue(new Error('no config'));

    const result = await service.resolve(stateId, ulbId, yearId);

    expect(result.sfcStatus).toMatchObject({ visible: true, value: 'yes' });
  });

  describe('ineligibleForms (TS-1490)', () => {
    const returned = (markedIneligible: boolean, rejectionRemarks: string | null = 'Not eligible.') =>
      q({ _id: formId, currentFormStatus: FORM_STATUS.RETURNED_BY_PMU, markedIneligible, rejectionRemarks });

    it('lists every form PMU returned with "Mark ineligible", in form order', async () => {
      allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
      gtcForm.findOne.mockReturnValue(returned(true, '  GTC missing.  '));
      sfcModel.findOne.mockReturnValue(
        q({ currentFormStatus: FORM_STATUS.RETURNED_BY_PMU, markedIneligible: true, rejectionRemarks: 'SFC lapsed.' }),
      );

      const result = await service.resolve(stateId, ulbId, yearId);

      expect(result.ineligibleForms).toEqual([
        { formName: 'SFC Status', remarks: 'SFC lapsed.' },
        { formName: 'Grant Transfer Certificate', remarks: 'GTC missing.' },
      ]);
      expect(result.sfcStatus).toMatchObject({ visible: false, returned: true, ineligible: true });
    });

    it('leaves out a plain Return', async () => {
      allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
      ebForm.findOne.mockReturnValue(returned(false));

      expect((await service.resolve(stateId, ulbId, yearId)).ineligibleForms).toEqual([]);
    });

    it('drops the form once the State resubmits it (no longer at 14), even with the flag still set', async () => {
      allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
      dfForm.findOne.mockReturnValue(
        q({ _id: formId, currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_PMU, markedIneligible: true }),
      );

      expect((await service.resolve(stateId, ulbId, yearId)).ineligibleForms).toEqual([]);
    });

    it('keeps the form while the State is revising it as a draft (2)', async () => {
      allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
      gtcForm.findOne.mockReturnValue(
        q({ _id: formId, currentFormStatus: FORM_STATUS.IN_PROGRESS, markedIneligible: true, rejectionRemarks: 'No GTC.' }),
      );

      expect((await service.resolve(stateId, ulbId, yearId)).ineligibleForms).toEqual([
        { formName: 'Grant Transfer Certificate', remarks: 'No GTC.' },
      ]);
    });

    it('leaves out SFC Status once the State has an SFC exemption', async () => {
      allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
      sfcModel.findOne.mockReturnValue(returned(true));
      exemptions.resolveDiscretionary.mockResolvedValue({ currentFormStatus: FORM_STATUS.UNDER_REVIEW_BY_MOHUA });

      const result = await service.resolve(stateId, ulbId, yearId);

      expect(result.ineligibleForms).toEqual([]);
      expect(result.sfcStatus).toMatchObject({ ineligible: false });
    });

    it('gives null remarks when none were stored', async () => {
      unspentForm.findOne.mockReturnValue(returned(true, null));

      expect((await service.resolve(stateId, ulbId, yearId)).ineligibleForms).toEqual([
        { formName: '14th FC Unspent Balance', remarks: null },
      ]);
    });
  });
  describe('once PMU has acted on all five forms', () => {
    const at = (status: number, extra: Record<string, unknown> = {}) =>
      q({ _id: formId, currentFormStatus: status, activeDatasetVersion: 3, ...extra });

    it('shows each approved form on its own and flags the returned ones', async () => {
      allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
      sfcModel.findOne.mockReturnValue(
        q({ currentFormStatus: FORM_STATUS.RETURNED_BY_PMU, markedIneligible: true, rejectionRemarks: 'Lapsed.' }),
      );
      ebForm.findOne.mockReturnValue(at(FORM_STATUS.RETURNED_BY_PMU));
      dfRow.findOne.mockReturnValue(q({ totalGrantAllocation: 500000 }));

      const result = await service.resolve(stateId, ulbId, yearId);

      expect(result.sfcStatus).toMatchObject({ visible: false, returned: true, ineligible: true, value: null });
      expect(result.electedBody).toMatchObject({ visible: false, returned: true, ineligible: false, value: null });
      expect(result.devolution).toMatchObject({ visible: true, returned: false, amount: 500000 });
      expect(result.fcUnspent).toMatchObject({ visible: true, returned: false, value: 'No', amount: null });
      expect(ebRow.findOne).not.toHaveBeenCalled();
    });

    it('counts a return by the SO (16) or MoHUA (6) as returned too', async () => {
      allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
      ebForm.findOne.mockReturnValue(at(FORM_STATUS.RETURNED_BY_SO));
      unspentForm.findOne.mockReturnValue(at(FORM_STATUS.RETURNED_BY_MOHUA));

      const result = await service.resolve(stateId, ulbId, yearId);

      expect(result.electedBody.returned).toBe(true);
      expect(result.fcUnspent.returned).toBe(true);
      expect(result.sfcStatus).toMatchObject({ visible: true, returned: false });
    });

    it('flags nothing as returned while any form is still with PMU', async () => {
      allAt(FORM_STATUS.UNDER_REVIEW_BY_SO);
      sfcModel.findOne.mockReturnValue(q({ currentFormStatus: FORM_STATUS.RETURNED_BY_PMU }));
      gtcForm.findOne.mockReturnValue(at(FORM_STATUS.UNDER_REVIEW_BY_PMU));

      const result = await service.resolve(stateId, ulbId, yearId);

      expect(conditionsOf(result).every((c) => !c.visible && !c.returned)).toBe(true);
    });
  });
});
