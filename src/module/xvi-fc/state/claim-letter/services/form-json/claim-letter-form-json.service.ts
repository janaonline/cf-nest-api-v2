import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import type { FieldConfig } from 'src/module/xvi-fc/common/types/field-config.type';
import {
  CLAIM_LETTER_DEFAULT_MAX_LETTERS,
  CLAIM_LETTER_FORM_ID,
  CLAIM_LETTER_MAX_LETTERS_LIMIT,
} from '../../constants/claim-letter.constants';
import {
  CLAIM_LETTER_CLAIM_AMOUNT_EDITABLE_META_KEY,
  CLAIM_LETTER_VARIANCE_LOWER_META_KEY,
  CLAIM_LETTER_VARIANCE_LOWER_PERCENT,
  CLAIM_LETTER_VARIANCE_UPPER_META_KEY,
  CLAIM_LETTER_VARIANCE_UPPER_PERCENT,
  type ClaimLetterClaimAmountConfig,
} from '../../helpers/claim-letter-financial.helpers';

export interface ClaimLetterFormConfig {
  questions: FieldConfig[];
  /** `meta.claimAmountEditable === true` only; off means the claim is the allocation (ADR 0006). */
  claimAmountEditable: boolean;
  /** The band; applies only while `claimAmountEditable` is on. */
  varianceLowerPercent: number;
  varianceUpperPercent: number;
  /** Letter-detail questions in `meta.letterDetailKeys` order; empty when not configured. */
  letterQuestions: FieldConfig[];
  /** Keys the "Prefill from previous batch" button leaves alone (e.g. Letter No., Letter date). */
  letterSkipPrefill: Set<string>;
  /** False when no valid key is configured: Download and Submit are then blocked. */
  letterConfigured: boolean;
  /** Documents merged after the signed letter into the final claim letter, in order (`meta.mergeDocuments`). */
  mergeDocuments: ClaimLetterMergeDocument[];
  /** Claim letters a State may hold per installment (`meta.maxClaimLetters`, 1-10, default 3; ADR 0009). */
  maxClaimLetters: number;
  /** The last draft needs every ULB in a letter; off only when `meta.lastLetterNeedsAllUlbs === false` (ADR 0010). */
  lastLetterNeedsAllUlbs: boolean;
}

/** The cap and the last-letter rule, as submit reads them. */
export type ClaimLetterLastLetterRules = Pick<ClaimLetterFormConfig, 'maxClaimLetters' | 'lastLetterNeedsAllUlbs'>;

/** The claim-amount switch and band of a loaded config. */
export function claimAmountConfigOf(config: ClaimLetterFormConfig): ClaimLetterClaimAmountConfig {
  return {
    editable: config.claimAmountEditable,
    lowerPercent: config.varianceLowerPercent,
    upperPercent: config.varianceUpperPercent,
  };
}

/** One supporting document of the final PDF: read from form `formId`, first `fileKeys` entry set. */
export interface ClaimLetterMergeDocument {
  label: string;
  formId: number;
  fileKeys: string[];
  optional: boolean;
}

const LETTER_KEYS_META_KEY = 'letterDetailKeys';
const LETTER_SKIP_PREFILL_META_KEY = 'letterDetailSkipPrefill';
const MERGE_DOCUMENTS_META_KEY = 'mergeDocuments';
const MAX_CLAIM_LETTERS_META_KEY = 'maxClaimLetters';
const LAST_LETTER_NEEDS_ALL_ULBS_META_KEY = 'lastLetterNeedsAllUlbs';
const SIGNED_FILE_KEY = 'signedClaimFile';

@Injectable()
export class ClaimLetterFormJsonService {
  private readonly logger = new Logger(ClaimLetterFormJsonService.name);

  constructor(private readonly formJsonService: FormJsonService) {}

  /** One fetch of formjson 26, with everything derived from it; never fetch it again for another part.
   *  An unseeded year logs a warning and returns defaults. */
  async loadFormConfig(yearId: string): Promise<ClaimLetterFormConfig> {
    try {
      const formJson = await this.formJsonService.findActiveByDesignYearAndFormId(yearId, CLAIM_LETTER_FORM_ID);
      const questions = formJson.data ?? [];
      const letterQuestions = this.resolveLetterQuestions(questions, formJson.meta);
      return {
        questions,
        claimAmountEditable: formJson.meta?.[CLAIM_LETTER_CLAIM_AMOUNT_EDITABLE_META_KEY] === true,
        varianceLowerPercent: this.resolvePercent(
          formJson.meta,
          CLAIM_LETTER_VARIANCE_LOWER_META_KEY,
          CLAIM_LETTER_VARIANCE_LOWER_PERCENT,
        ),
        varianceUpperPercent: this.resolvePercent(
          formJson.meta,
          CLAIM_LETTER_VARIANCE_UPPER_META_KEY,
          CLAIM_LETTER_VARIANCE_UPPER_PERCENT,
        ),
        letterQuestions,
        letterSkipPrefill: this.resolveStringSet(formJson.meta?.[LETTER_SKIP_PREFILL_META_KEY]),
        letterConfigured: letterQuestions.length > 0,
        mergeDocuments: this.resolveMergeDocuments(formJson.meta?.[MERGE_DOCUMENTS_META_KEY]),
        maxClaimLetters: this.resolveMaxClaimLetters(formJson.meta?.[MAX_CLAIM_LETTERS_META_KEY]),
        // Anything but an explicit false keeps the rule: a missing key never switches it off (ADR 0010).
        lastLetterNeedsAllUlbs: formJson.meta?.[LAST_LETTER_NEEDS_ALL_ULBS_META_KEY] !== false,
      };
    } catch (err) {
      if (err instanceof NotFoundException) {
        this.logger.warn(`Claim Letter formjsons (formId ${CLAIM_LETTER_FORM_ID}) not seeded for year ${yearId}.`);
        return {
          questions: [],
          claimAmountEditable: false,
          varianceLowerPercent: CLAIM_LETTER_VARIANCE_LOWER_PERCENT,
          varianceUpperPercent: CLAIM_LETTER_VARIANCE_UPPER_PERCENT,
          letterQuestions: [],
          letterSkipPrefill: new Set(),
          letterConfigured: false,
          mergeDocuments: [],
          maxClaimLetters: CLAIM_LETTER_DEFAULT_MAX_LETTERS,
          lastLetterNeedsAllUlbs: true,
        };
      }
      throw err;
    }
  }

  /** Convenience wrapper over loadFormConfig for callers that only need the claim-amount switch and band. */
  async loadClaimAmountConfig(yearId: string): Promise<ClaimLetterClaimAmountConfig> {
    return claimAmountConfigOf(await this.loadFormConfig(yearId));
  }

  /** Convenience wrapper over loadFormConfig for submit's last-letter check. */
  async loadLastLetterRules(yearId: string): Promise<ClaimLetterLastLetterRules> {
    const { maxClaimLetters, lastLetterNeedsAllUlbs } = await this.loadFormConfig(yearId);
    return { maxClaimLetters, lastLetterNeedsAllUlbs };
  }

  /** Missing means the default; anything but a whole number 1-10 is logged and ignored. */
  private resolveMaxClaimLetters(raw: unknown): number {
    if (raw === undefined) return CLAIM_LETTER_DEFAULT_MAX_LETTERS;
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= CLAIM_LETTER_MAX_LETTERS_LIMIT) {
      return raw;
    }
    this.logger.warn(
      `Claim letter meta.${MAX_CLAIM_LETTERS_META_KEY} must be a whole number 1-${CLAIM_LETTER_MAX_LETTERS_LIMIT}; ` +
        `got ${JSON.stringify(raw)}, using ${CLAIM_LETTER_DEFAULT_MAX_LETTERS}.`,
    );
    return CLAIM_LETTER_DEFAULT_MAX_LETTERS;
  }

  private resolvePercent(meta: Record<string, unknown> | undefined, key: string, fallback: number): number {
    const raw = meta?.[key];
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : fallback;
  }

  /** A listed key must be unique, have a question and not be the signed file; bad keys are logged
   *  and skipped. */
  private resolveLetterQuestions(questions: FieldConfig[], meta: Record<string, unknown> | undefined): FieldConfig[] {
    const raw = meta?.[LETTER_KEYS_META_KEY];
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      this.logger.warn(`Claim letter meta.${LETTER_KEYS_META_KEY} is not an array; letter details disabled.`);
      return [];
    }

    const questionByKey = new Map(questions.map((q) => [q.key, q]));
    const seen = new Set<string>();
    const letterQuestions: FieldConfig[] = [];
    for (const key of raw as unknown[]) {
      const question = typeof key === 'string' ? questionByKey.get(key) : undefined;
      if (!question || key === SIGNED_FILE_KEY || seen.has(key as string)) {
        this.logger.warn(`Claim letter letter-detail key skipped (unknown, duplicate or reserved): ${String(key)}`);
        continue;
      }
      seen.add(key as string);
      letterQuestions.push(question);
    }
    return letterQuestions;
  }

  /** Entries need a label, a numeric formId and at least one file key; others are logged and skipped. */
  private resolveMergeDocuments(raw: unknown): ClaimLetterMergeDocument[] {
    if (!Array.isArray(raw)) return [];
    const documents: ClaimLetterMergeDocument[] = [];
    for (const entry of raw as unknown[]) {
      const doc = entry as { label?: unknown; formId?: unknown; fileKeys?: unknown; optional?: unknown };
      const fileKeys = Array.isArray(doc?.fileKeys)
        ? doc.fileKeys.filter((k): k is string => typeof k === 'string')
        : [];
      if (typeof doc?.label !== 'string' || !doc.label.trim() || typeof doc.formId !== 'number' || !fileKeys.length) {
        this.logger.warn(
          `Claim letter merge document skipped (needs label, formId, fileKeys): ${JSON.stringify(entry)}`,
        );
        continue;
      }
      documents.push({ label: doc.label.trim(), formId: doc.formId, fileKeys, optional: doc.optional === true });
    }
    return documents;
  }

  private resolveStringSet(raw: unknown): Set<string> {
    return new Set(Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : []);
  }
}
