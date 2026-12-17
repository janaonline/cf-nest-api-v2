import { Injectable } from '@nestjs/common';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
import { ulbFormInPmuReview } from 'src/module/xvi-fc/common/utils/claim-gate.util';
import { getNationalUlbStatusLabel } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.constants';
import { SLB_FORM_ID } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { MohuaOverviewUlbProgressService, type UlbFormStatusCodes } from './mohua-overview-ulb-progress.service';
import {
  MOHUA_OVERVIEW_SLB_SUBMITTED_STATUSES,
  MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES,
} from './mohua-overview.constants';
import type { MohuaUlbFormStatus, MohuaUlbForms } from './mohua-ulb-forms.types';

const NOT_STARTED_LABEL = 'Not started';

/**
 * One ULB's five forms as MoHUA needs to show them: the status text and whether the ULB has submitted
 * the form to the State. The submitted rule lives here only, so the UI never keeps its own copy.
 */
@Injectable()
export class MohuaUlbFormsService {
  constructor(
    private readonly ulbProgressService: MohuaOverviewUlbProgressService,
    private readonly adminWorkflowConfig: AdminWorkflowConfigService,
    private readonly formJson: FormJsonService,
  ) {}

  async get(ulbId: string, yearId: string): Promise<MohuaUlbForms> {
    const [codes, slbLabels, sources] = await Promise.all([
      this.ulbProgressService.loadUlbFormStatuses(yearId, ulbId),
      this.adminWorkflowConfig.getStatusLabels(SLB_FORM_ID, yearId),
      this.formJson.findEnabledClaimEligibilitySources(yearId),
    ]);
    const slbLabelOf = (code: number) => slbLabels[code] ?? getFormStatusLabel(code);
    // 8 reads "Pending PMU Review" only once the form's gate needs PMU (rollout 05); before that, or after a rollback,
    // it is still "Approved by State".
    const inReview = new Set(
      sources.filter((s) => ulbFormInPmuReview(s.claimEligibility?.acceptedFormStatuses)).map((s) => s.formId),
    );
    const ulbLabelOf = (formId: number) => (code: number) =>
      code === FORM_STATUS.APPROVED_BY_STATE && !inReview.has(formId)
        ? getFormStatusLabel(code)
        : getNationalUlbStatusLabel(code);

    const status = (
      key: keyof UlbFormStatusCodes,
      submittedStatuses: ReadonlySet<number>,
      labelOf: (code: number) => string,
      notStartedLabel = NOT_STARTED_LABEL,
    ): MohuaUlbFormStatus => {
      const statusCode = codes[key];
      return {
        statusCode,
        statusLabel: statusCode === null ? notStartedLabel : labelOf(statusCode),
        submitted: statusCode !== null && submittedStatuses.has(statusCode),
      };
    };

    return {
      forms: {
        audited: status('audited', MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES, ulbLabelOf(30)),
        unaudited: status('unaudited', MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES, ulbLabelOf(31)),
        pfms: status('pfms', MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES, ulbLabelOf(33)),
        // No SLB record shows like status 1 does in the SLB list and detail: its configured label, if any.
        slb: status(
          'slb',
          MOHUA_OVERVIEW_SLB_SUBMITTED_STATUSES,
          slbLabelOf,
          slbLabels[FORM_STATUS.NOT_STARTED] ?? NOT_STARTED_LABEL,
        ),
        dur: status('dur', MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES, ulbLabelOf(36)),
      },
    };
  }
}
