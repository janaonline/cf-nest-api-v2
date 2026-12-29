import { Injectable } from '@nestjs/common';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import { readRowExpiryPolicy, type RowExpiryPolicy } from 'src/module/xvi-fc/common/utils/row-expiry.util';
import {
  EULB_FORM_ID,
  EULB_FORM_JSON_TYPE,
} from 'src/module/xvi-fc/state/elected-urban-local-bodies/constants/elected-urban-local-bodies.constants';
import {
  EulbTypedFieldConfig,
  validateEulbFormJsonData,
} from 'src/module/xvi-fc/state/elected-urban-local-bodies/helpers/elected-urban-local-bodies-form-json.helpers';

@Injectable()
export class EulbFormJsonConfigService {
  constructor(private readonly formJsonService: FormJsonService) {}

  /**
   * Loads and validates EULB field config from the formJsons collection.
   * With yearId: uses Redis-backed findActiveByDesignYearAndFormId (same cache path as SFC).
   * Without yearId: falls back to findByType for routes without a year context (e.g. getQuestions).
   */
  async loadFields(yearId?: string): Promise<EulbTypedFieldConfig[]> {
    const formJson = yearId
      ? await this.formJsonService.findActiveByDesignYearAndFormId(yearId, EULB_FORM_ID)
      : await this.formJsonService.findByType(EULB_FORM_JSON_TYPE);
    return validateEulbFormJsonData(formJson.data);
  }

  /** The `claimEligibility` term-expiry policy (`rowExpiry`); null when absent or the config can't be read. */
  async loadExpiryPolicy(yearId: string): Promise<RowExpiryPolicy | null> {
    try {
      const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(yearId, EULB_FORM_ID);
      return readRowExpiryPolicy(formJson.claimEligibility);
    } catch {
      return null;
    }
  }
}
