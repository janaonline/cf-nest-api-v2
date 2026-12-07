import { Injectable } from '@nestjs/common';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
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
  ) {}

  async get(ulbId: string, yearId: string): Promise<MohuaUlbForms> {
    const [codes, slbLabels] = await Promise.all([
      this.ulbProgressService.loadUlbFormStatuses(yearId, ulbId),
      this.adminWorkflowConfig.getStatusLabels(SLB_FORM_ID, yearId),
    ]);
    const slbLabelOf = (code: number) => slbLabels[code] ?? getFormStatusLabel(code);

    const status = (
      key: keyof UlbFormStatusCodes,
      submittedStatuses: ReadonlySet<number>,
      labelOf: (code: number) => string = getFormStatusLabel,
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
        audited: status('audited', MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES),
        unaudited: status('unaudited', MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES),
        pfms: status('pfms', MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES),
        // No SLB record shows like status 1 does in the SLB list and detail: its configured label, if any.
        slb: status(
          'slb',
          MOHUA_OVERVIEW_SLB_SUBMITTED_STATUSES,
          slbLabelOf,
          slbLabels[FORM_STATUS.NOT_STARTED] ?? NOT_STARTED_LABEL,
        ),
        dur: status('dur', MOHUA_OVERVIEW_ULB_SUBMITTED_STATUSES),
      },
    };
  }
}
