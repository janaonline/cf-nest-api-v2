import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { MohuaUlbFormsService } from './mohua-ulb-forms.service';

describe('MohuaUlbFormsService.get', () => {
  const build = (
    codes: Record<'audited' | 'unaudited' | 'pfms' | 'slb' | 'dur', number | null>,
    slbLabels: Record<number, string> = {},
  ) => {
    const progress = { loadUlbFormStatuses: jest.fn().mockResolvedValue(codes) };
    const adminWorkflowConfig = {
      getStatusLabels: jest.fn().mockResolvedValue(slbLabels),
    };
    return { service: new MohuaUlbFormsService(progress as never, adminWorkflowConfig as never), progress };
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
