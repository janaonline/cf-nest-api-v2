import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import { parseActions, parseStatusLabels } from './admin-workflow-config.helpers';
import type { AdminActionLimits, AdminWorkflowAction, StatusLabelResolver } from './admin-workflow.types';

interface RawAdminWorkflow {
  formJsonId: string | null;
  raw: unknown;
}

/**
 * Reads `formjsons.adminWorkflow` for one form and design year (Redis-cached, no TTL) and validates it on
 * every read, since Compass edits skip the API's DTO. Missing or invalid config means no labels and no actions.
 */
@Injectable()
export class AdminWorkflowConfigService {
  private readonly logger = new Logger(AdminWorkflowConfigService.name);
  /** Each config problem is logged once per process, not on every read. */
  private readonly loggedIssues = new Set<string>();

  constructor(private readonly formJsonService: FormJsonService) {}

  /**
   * Only the configured overrides, e.g. `{ 4: 'Returned' }`; for a UI that keeps its own default labels. Labels are
   * display only, so a failed lookup falls back to the defaults instead of failing the read that asked.
   */
  async getStatusLabels(formId: number, yearId: string): Promise<Record<number, string>> {
    let raw: unknown;
    try {
      ({ raw } = await this.load(formId, yearId));
    } catch (err) {
      this.logger.warn(
        `formjsons adminWorkflow labels (formId ${formId}, year ${yearId}) unavailable, using defaults: ${String(err)}`,
      );
      return {};
    }
    const { value, issues } = parseStatusLabels(raw);
    this.logIssues(formId, yearId, issues);
    return value;
  }

  async getStatusLabelResolver(formId: number, yearId: string): Promise<StatusLabelResolver> {
    const labels = await this.getStatusLabels(formId, yearId);
    return (status) => labels[status] ?? getFormStatusLabel(status);
  }

  async getActions(
    formId: number,
    yearId: string,
    limits: AdminActionLimits,
  ): Promise<{ formJsonId: string | null; actions: AdminWorkflowAction[]; labelOf: StatusLabelResolver }> {
    const { formJsonId, raw } = await this.load(formId, yearId);
    const labels = parseStatusLabels(raw);
    const actions = parseActions(raw, limits);
    this.logIssues(formId, yearId, [...labels.issues, ...actions.issues]);
    return {
      formJsonId,
      actions: actions.value,
      labelOf: (status) => labels.value[status] ?? getFormStatusLabel(status),
    };
  }

  private async load(formId: number, yearId: string): Promise<RawAdminWorkflow> {
    try {
      const doc = await this.formJsonService.findActiveByDesignYearAndFormId(yearId, formId);
      return { formJsonId: doc._id ? String(doc._id) : null, raw: doc.adminWorkflow ?? null };
    } catch (err) {
      if (err instanceof NotFoundException) return { formJsonId: null, raw: null };
      throw err;
    }
  }

  private logIssues(formId: number, yearId: string, issues: string[]): void {
    for (const issue of issues) {
      const key = `${formId}:${yearId}:${issue}`;
      if (this.loggedIssues.has(key)) continue;
      this.loggedIssues.add(key);
      this.logger.warn(`formjsons adminWorkflow (formId ${formId}, year ${yearId}): ${issue}`);
    }
  }
}
