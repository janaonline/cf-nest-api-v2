import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { MohuaUlbFormsService } from './mohua-ulb-forms.service';

describe('MohuaUlbFormsService.get', () => {
  const build = (
    codes: Record<'audited' | 'unaudited' | 'pfms' | 'slb' | 'dur', number | null>,
    slbLabels: Record<number, string> = {},
    gates: Record<number, number[]> = {},
  ) => {
    const progress = { loadUlbFormStatuses: jest.fn().mockResolvedValue(codes) };
    const adminWorkflowConfig = {
      getStatusLabels: jest.fn().mockResolvedValue(slbLabels),
    };
    const formJson = {
      findEnabledClaimEligibilitySources: jest.fn().mockResolvedValue(
        Object.entries(gates).map(([formId, accepted]) => ({
          formId: Number(formId),
          claimEligibility: { acceptedFormStatuses: accepted },
        })),
      ),
    };
    return {
      service: new MohuaUlbFormsService(progress as never, adminWorkflowConfig as never, formJson as never),
      progress,
    };
  };

  it("shows SLB's configured label (e.g. 'Returned' for 4) and leaves the other forms' labels alone", async () => {
    const { service } = build(
      {
        audited: FORM_STATUS.RETURNED_BY_STATE,
        unaudited: null,
        pfms: null,
        slb: FORM_STATUS.RETURNED_BY_STATE,
        dur: null,
      },
      { [FORM_STATUS.RETURNED_BY_STATE]: 'Returned' },
    );

    const { forms } = await service.get('ulb', 'year');

    expect(forms.slb).toEqual({ statusCode: 4, statusLabel: 'Returned', submitted: false });
    expect(forms.audited.statusLabel).toBe('Returned by State');
  });

  it('labels each form and marks submitted from the shared rule', async () => {
    const { service, progress } = build({
      audited: FORM_STATUS.UNDER_REVIEW_BY_STATE,
      unaudited: FORM_STATUS.IN_PROGRESS,
      pfms: FORM_STATUS.APPROVED_BY_STATE,
      slb: FORM_STATUS.APPROVED_BY_STATE,
      dur: null,
    });

    const { forms } = await service.get('ulb1', 'year1');

    expect(progress.loadUlbFormStatuses).toHaveBeenCalledWith('year1', 'ulb1');
    expect(forms.audited).toEqual({ statusCode: 3, statusLabel: 'Under Review by State', submitted: false });
    expect(forms.unaudited).toMatchObject({ statusLabel: 'In Progress', submitted: false });
    expect(forms.pfms.submitted).toBe(true);
    expect(forms.slb.submitted).toBe(true);
    expect(forms.dur).toEqual({ statusCode: null, statusLabel: 'Not started', submitted: false });
  });

  it('names PMU review for the ULB forms in it, while SLB at 8 keeps its own label', async () => {
    const { service } = build(
      {
        audited: FORM_STATUS.APPROVED_BY_STATE,
        unaudited: FORM_STATUS.UNDER_REVIEW_BY_SO,
        pfms: FORM_STATUS.RETURNED_BY_PMU,
        slb: FORM_STATUS.APPROVED_BY_STATE,
        dur: null,
      },
      {},
      { 30: [15, 5, 7], 31: [15, 5, 7], 33: [15, 5, 7], 36: [15, 5, 7], 32: [8, 5, 7] },
    );

    const { forms } = await service.get('ulb1', 'year1');

    expect(forms.audited).toEqual({ statusCode: 8, statusLabel: 'Pending PMU Review', submitted: true });
    expect(forms.unaudited).toEqual({ statusCode: 15, statusLabel: 'Approved by PMU', submitted: true });
    expect(forms.pfms).toEqual({ statusCode: 14, statusLabel: 'Returned by PMU', submitted: false });
    expect(forms.slb.statusLabel).toBe('Approved by State');
  });

  it.each([
    ['before the switch', [5, 7, 8]],
    ['after a rollback', [8, 15, 5, 7]],
  ])('keeps 8 as "Approved by State" %s, when the gate still takes 8', async (_label, gate) => {
    const { service } = build(
      { audited: FORM_STATUS.APPROVED_BY_STATE, unaudited: null, pfms: null, slb: null, dur: null },
      {},
      { 30: gate },
    );

    const { forms } = await service.get('ulb1', 'year1');

    expect(forms.audited.statusLabel).toBe('Approved by State');
  });

  it('counts any form as submitted only once the State approved it (8 or later), SLB included', async () => {
    const { service } = build({
      audited: null,
      unaudited: null,
      pfms: FORM_STATUS.UNDER_REVIEW_BY_STATE,
      slb: FORM_STATUS.UNDER_REVIEW_BY_STATE,
      dur: null,
    });

    const { forms } = await service.get('ulb1', 'year1');

    expect(forms.pfms.submitted).toBe(false);
    expect(forms.slb.submitted).toBe(false);
  });

  it("shows a missing SLB with the configured status-1 label, still not submitted; other forms keep 'Not started'", async () => {
    const empty = { audited: null, unaudited: null, pfms: null, slb: null, dur: null };

    const { forms } = await build(empty, { [FORM_STATUS.NOT_STARTED]: 'Yet to start' }).service.get('ulb1', 'year1');
    const { forms: unconfigured } = await build(empty).service.get('ulb1', 'year1');

    expect(forms.slb).toEqual({ statusCode: null, statusLabel: 'Yet to start', submitted: false });
    expect(forms.dur.statusLabel).toBe('Not started');
    expect(unconfigured.slb.statusLabel).toBe('Not started');
  });
});
