import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import { FORM_STATUS, FormHistoryAction, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { CLAIM_LETTER_RETURN_DEFAULT_REMARK } from '../../constants/claim-letter.constants';
import { FormJsonService } from 'src/master/form-json/form-json.service';
import type { IFormJson } from 'src/master/form-json/interfaces/form-json.interface';
import { AdminWorkflowConfigService } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow-config.service';
import type { StatusLabelResolver } from 'src/module/xvi-fc/common/admin-workflow/admin-workflow.types';
import { claimSourceFiltersByDesignYear } from 'src/module/xvi-fc/common/utils/claim-eligibility-source-query.util';
import { claimWaitingStatuses, isClaimWaitingStatus } from '../../../../common/utils/claim-gate.util';
import type { DecisionRecord } from 'src/module/xvi-fc/common/utils/xvi-fc-decision.util';
import { AnnualAccountFormStatus, FORM_STATUS_ID } from 'src/schemas/xvi-fc/annual-account.schema';
import { ClaimLetterBatch, ClaimLetterBatchDocument } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import {
  ClaimLetterBatchUlb,
  ClaimLetterBatchUlbDocument,
} from 'src/schemas/xvi-fc/state/claim-letter-batch-ulb.schema';
import { SLB_FORM_ID } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { claimLetterName } from '../../helpers/claim-letter-returned.helpers';

/** Who decided, and why: what each moved document's history row is built from. */
interface HistoryContext {
  approve: boolean;
  toStatus: number;
  decision: DecisionRecord;
  /** The SO's remark on a return; null on approve. */
  remark: string | null;
  claimLetterId: Types.ObjectId;
  connection: Connection;
  session: ClientSession;
  /** A form's configured status labels for a design year (`formjsons.adminWorkflow.statusLabels`). */
  labelsFor: (formId: number, yearId: string) => Promise<StatusLabelResolver>;
}

/** One document the write moved, with the status it moved from. */
interface MovedDoc {
  doc: Record<string, unknown>;
  fromStatus: number | null;
}

/** The form's own history collection, and how one of its rows is built from a moved document. */
interface HistoryWriter {
  collection: string;
  /** Fields of the moved document the rows read (besides `_id`). */
  fields: string[];
  rows: (moved: MovedDoc[], ctx: HistoryContext) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>;
}

/**
 * Where one source form's status lives. State forms wait for a claim letter at UNDER_REVIEW_BY_SO (15). A ULB form
 * waits at its gate's statuses (ADR 0011, `ulbWaiting`); `fromStatus` 8 is only its fallback. The SO approving the
 * letter moves both to UNDER_REVIEW_BY_MOHUA (5).
 */
interface FormTarget {
  collection: string;
  /** The field holding the form's status number, which the write is conditional on. */
  statusField: string;
  fromStatus: number;
  /** A ULB-owned form: its waiting statuses come from config, not `fromStatus`. */
  ulb?: true;
  /** `{ field: value }` written next to the status; the values come from the target status. */
  buildSet: (toStatus: number) => Record<string, unknown>;
  /** Row-level collection for forms whose rows carry their own review status (Elected Body, FC Unspent, Devolution). */
  rowCollection?: string;
  /** Row statuses a row moves from; `null` also matches a row with no status yet (Devolution rows). */
  rowFromStatuses?: (number | null)[];
  /** Row field that shows the State why a row was returned; Devolution rows have none. */
  rowRemarkField?: string;
  /** What an SO return writes next to the status: the remark where the form shows one. */
  buildReturnSet: (remark: string | null, decision: DecisionRecord) => Record<string, unknown>;
  /** Array filters `buildReturnSet`'s `$[name]` paths need (Annual Accounts' approved documents). */
  returnArrayFilters?: Record<string, unknown>[];
  /** The form's history collection: one row per form the SO's decision moved. SLB has none: it is deemed approved. */
  history?: HistoryWriter;
  /** The row history collection, for row forms that have one (Elected Body, FC Unspent; Devolution rows have none). */
  rowHistory?: HistoryWriter;
}

const stampedAt = (ctx: HistoryContext) => ({ createdAt: ctx.decision.decidedAt, updatedAt: ctx.decision.decidedAt });

/** A State form's history row (SFC, GTC, Devolution, Elected Body): the shared `FormHistoryAction` shape. */
const stateFormHistory = (
  collection: string,
  formField: string,
  extra: Record<string, unknown> = {},
  extraFields: string[] = [],
): HistoryWriter => ({
  collection,
  fields: ['state', 'year', ...extraFields],
  rows: (moved, ctx) =>
    moved.map(({ doc, fromStatus }) => ({
      [formField]: doc['_id'],
      state: doc['state'],
      year: doc['year'],
      ...Object.fromEntries(extraFields.map((field) => [field, doc[field]])),
      action: ctx.approve ? FormHistoryAction.SO_APPROVE : FormHistoryAction.SO_RETURN,
      fromStatus,
      toStatus: ctx.toStatus,
      changedBy: ctx.decision.decidedBy.userId,
      changedAt: ctx.decision.decidedAt,
      ip: ctx.decision.decidedBy.ipAddress ?? undefined,
      userAgent: ctx.decision.decidedBy.userAgent ?? undefined,
      ...(ctx.remark && { remarks: ctx.remark }),
      data: { claimLetter: ctx.claimLetterId },
      ...extra,
      isActive: true,
      isDeleted: false,
      ...stampedAt(ctx),
    })),
});

/** FC Unspent's form history has no `action`; each row carries the form's `auditRevision`. */
const fcUnspentFormHistory: HistoryWriter = {
  collection: 'xvifc_unspent_state_form_logs',
  fields: ['state', 'year', 'auditRevision'],
  rows: (moved, ctx) =>
    moved.map(({ doc, fromStatus }) => ({
      fcUnspentForm: doc['_id'],
      state: doc['state'],
      year: doc['year'],
      fromStatus,
      toStatus: ctx.toStatus,
      auditRevision: (doc['auditRevision'] as number | undefined) ?? 0,
      applicableFc: null,
      data: {
        claimLetter: ctx.claimLetterId,
        action: ctx.approve ? FormHistoryAction.SO_APPROVE : FormHistoryAction.SO_RETURN,
      },
      snapshot: [],
      ...(ctx.remark && { remarks: ctx.remark }),
      changedBy: ctx.decision.decidedBy.userId,
      changedAt: ctx.decision.decidedAt,
      ip: ctx.decision.decidedBy.ipAddress ?? undefined,
      userAgent: ctx.decision.decidedBy.userAgent ?? undefined,
      isActive: true,
      isDeleted: false,
      ...stampedAt(ctx),
    })),
};

/** Elected Body / FC Unspent row history: previous and current status per row. */
const rowHistory = (collection: string): HistoryWriter => ({
  collection,
  fields: ['form', 'state', 'year'],
  rows: (moved, ctx) =>
    moved.map(({ doc, fromStatus }) => ({
      row: doc['_id'],
      form: doc['form'],
      state: doc['state'],
      year: doc['year'],
      previousStatus: fromStatus,
      currentStatus: ctx.toStatus,
      snapshot: null,
      createdBy: ctx.decision.decidedBy.userId,
      updatedBy: ctx.decision.decidedBy.userId,
      ipAddress: ctx.decision.decidedBy.ipAddress,
      userAgent: ctx.decision.decidedBy.userAgent,
      ...stampedAt(ctx),
    })),
});

/** The fields every ULB form log shares (Annual Accounts, Bank Account, DUR, SLB): a MoHUA-stage decision. */
const ulbLogEntry = (ctx: HistoryContext) => ({
  action: ctx.approve ? 'APPROVED' : 'RETURNED',
  actorStage: 'MOHUA',
  userInfo: { ...ctx.decision.decidedBy },
  note: ctx.approve ? SO_APPROVE_NOTE : ctx.remark || CLAIM_LETTER_RETURN_DEFAULT_REMARK,
  ...stampedAt(ctx),
});

/** Bank Account and DUR logs: `<idField>` plus the status and its label. */
const ulbFormHistory = (collection: string, idField: string, yearField: string): HistoryWriter => ({
  collection,
  fields: ['ulb', yearField],
  rows: (moved, ctx) =>
    moved.map(({ doc }) => ({
      [idField]: doc['_id'],
      ulb: doc['ulb'],
      designYear: doc[yearField],
      toStatus: ctx.toStatus,
      toStatusLabel: getFormStatusLabel(ctx.toStatus),
      ...ulbLogEntry(ctx),
    })),
});

/**
 * SLB's log keeps both sides, labelled with the form's configured labels like its submit and admin rows, so the
 * Portal Admin's timeline names each status one way. Labels are resolved once per design year, not per row.
 */
const slbFormHistory: HistoryWriter = {
  collection: 'xvifc_slb_form_logs',
  fields: ['ulb', 'year'],
  rows: async (moved, ctx) => {
    const years = [...new Set(moved.map(({ doc }) => String(doc['year'])))];
    const resolvers = new Map(
      await Promise.all(years.map(async (year) => [year, await ctx.labelsFor(SLB_FORM_ID, year)] as const)),
    );
    return moved.map(({ doc, fromStatus }) => {
      const labelOf = resolvers.get(String(doc['year'])) ?? getFormStatusLabel;
      return {
        slbFormId: doc['_id'],
        ulb: doc['ulb'],
        designYear: doc['year'],
        fromStatus,
        fromStatusLabel: fromStatus === null ? null : labelOf(fromStatus),
        toStatus: ctx.toStatus,
        toStatusLabel: labelOf(ctx.toStatus),
        ...ulbLogEntry(ctx),
      };
    });
  },
};

const ANNUAL_ACCOUNT_SECTIONS = {
  audited: { section: 'auditedData', formId: 30 },
  unaudited: { section: 'unauditedData', formId: 31 },
} as const;

/**
 * Annual Accounts logs by section, against the audited document's id (the {ulb, year} anchor every existing log
 * uses), so an unaudited section's anchor is looked up.
 */
const annualAccountHistory: HistoryWriter = {
  collection: 'xvifc_annualaccount_form_logs',
  fields: ['ulb', 'design_year', 'sectionType'],
  rows: async (moved, ctx) => {
    const unaudited = moved.filter(({ doc }) => doc['sectionType'] === 'unaudited').map(({ doc }) => doc);
    const anchors = unaudited.length
      ? await ctx.connection
          .collection('xvifc_annualaccounts')
          .find(
            { sectionType: 'audited', $or: unaudited.map((d) => ({ ulb: d['ulb'], design_year: d['design_year'] })) },
            { projection: { ulb: 1, design_year: 1 }, session: ctx.session },
          )
          .toArray()
      : [];
    const anchorOf = new Map(anchors.map((a) => [`${String(a['ulb'])}:${String(a['design_year'])}`, a['_id']]));
    return moved.map(({ doc }) => {
      const { section, formId } = ANNUAL_ACCOUNT_SECTIONS[doc['sectionType'] === 'unaudited' ? 'unaudited' : 'audited'];
      return {
        annualAccountId:
          section === 'unauditedData'
            ? (anchorOf.get(`${String(doc['ulb'])}:${String(doc['design_year'])}`) ?? doc['_id'])
            : doc['_id'],
        ulb: doc['ulb'],
        designYear: doc['design_year'],
        section,
        formId,
        toStatus: ANNUAL_ACCOUNT_STATUS_TEXT.get(ctx.toStatus),
        ...ulbLogEntry(ctx),
      };
    });
  },
};

const stateForm = (
  collection: string,
  history: HistoryWriter,
  options: {
    rowCollection?: string;
    rowFromStatuses?: (number | null)[];
    rowRemarkField?: string;
    rowHistory?: HistoryWriter;
  } = {},
): FormTarget => ({
  collection,
  statusField: 'currentFormStatus',
  fromStatus: FORM_STATUS.UNDER_REVIEW_BY_SO,
  buildSet: (toStatus) => ({ currentFormStatus: toStatus }),
  rowCollection: options.rowCollection,
  rowFromStatuses: options.rowFromStatuses ?? [FORM_STATUS.UNDER_REVIEW_BY_SO],
  rowRemarkField: options.rowRemarkField,
  history,
  rowHistory: options.rowHistory,
  // The same field a PMU rejection fills, so the State's form always shows the latest return's reason.
  buildReturnSet: (remark) => ({ rejectionRemarks: remark }),
});

const ulbForm = (collection: string, history: HistoryWriter | undefined, withLabel = false): FormTarget => ({
  collection,
  history,
  ulb: true,
  statusField: 'currentFormStatus',
  fromStatus: FORM_STATUS.APPROVED_BY_STATE,
  buildSet: (toStatus) => ({
    currentFormStatus: toStatus,
    ...(withLabel && { currentFormStatusLabel: getFormStatusLabel(toStatus) }),
  }),
  // Bank Account and DUR show MoHUA's decision note to the ULB; SLB has no decision field.
  buildReturnSet: (_remark, decision) => (withLabel ? { mohuaDecision: decision } : {}),
});

const ANNUAL_ACCOUNT_STATUS_TEXT = new Map(
  Object.entries(FORM_STATUS_ID).map(([text, id]) => [id, text as AnnualAccountFormStatus]),
);

const annualAccountForm = (): FormTarget => ({
  collection: 'xvifc_annualaccounts',
  history: annualAccountHistory,
  ulb: true,
  statusField: 'form_status_id',
  fromStatus: FORM_STATUS.APPROVED_BY_STATE,
  // Annual Accounts keeps the status as text plus an id, per section document.
  buildSet: (toStatus) => ({ form_status_id: toStatus, form_status: ANNUAL_ACCOUNT_STATUS_TEXT.get(toStatus) }),
  // A document the State approved stays locked for re-upload, so a return marks each one returned with the SO's note:
  // the ULB sees Re-upload, exactly as after a State return, and must re-upload it before resubmitting (a newer upload
  // makes the decision stale). Optional / undecided documents are left as they are.
  buildReturnSet: (_remark, decision) => ({ mohuaDecision: decision, 'documents.$[approved].stateDecision': decision }),
  returnArrayFilters: [{ 'approved.stateDecision.status': 'APPROVED' }],
});

/** formId (the claim-eligibility registry's ids, see master/form-json-config/CLAUDE.md) -> its storage. */
const FORM_TARGETS: Readonly<Record<number, FormTarget>> = {
  22: stateForm('xvifc_sfc', stateFormHistory('xvifc_sfc_logs', 'sfcStatusForm')),
  23: stateForm(
    'xvifc_elected_ulb_forms',
    stateFormHistory('xvifc_elected_ulb_form_logs', 'eulbForm', { snapshot: null }),
    {
      rowCollection: 'xvifc_elected_ulb_rows',
      rowRemarkField: 'rejectionRemark',
      rowHistory: rowHistory('xvifc_elected_ulb_row_logs'),
    },
  ),
  // Devolution rows have no PMU row review, so a row is still unset (null) when the SO approves its ULB's claim.
  // ponytail: Devolution rows have no history collection; the letter's own history covers which ULBs moved.
  24: stateForm(
    'xvifc_devolution_forms',
    stateFormHistory('xvifc_devolution_form_logs', 'devolutionFormulaForm', { snapshot: null }),
    {
      rowCollection: 'xvifc_devolution_rows',
      rowFromStatuses: [null, FORM_STATUS.UNDER_REVIEW_BY_SO],
    },
  ),
  25: stateForm('xvifc_unspent_state_forms', fcUnspentFormHistory, {
    rowCollection: 'xvifc_unspent_state_form_rows',
    rowRemarkField: 'rejectionRemark',
    rowHistory: rowHistory('xvifc_unspent_state_form_row_logs'),
  }),
  35: stateForm('xvifc_gtc', stateFormHistory('xvifc_gtc_logs', 'gtcForm', {}, ['installment'])),
  30: annualAccountForm(),
  31: annualAccountForm(),
  // SLB has no State review, but its log (read by the Portal Admin) records every status change, SO moves included.
  32: ulbForm('xvifc_slb_forms', slbFormHistory),
  33: ulbForm('xvifc_bankaccounts', ulbFormHistory('xvifc_bankaccount_form_logs', 'bankAccountId', 'designYear'), true),
  36: ulbForm('xvifc_dur_forms', ulbFormHistory('xvifc_dur_forms_logs', 'durId', 'design_year'), true),
};

/** State forms whose rows carry each ULB's own status: an SO return reopens the row of each ULB it was picked for. */
export const CLAIM_LETTER_ROW_FORM_IDS: readonly number[] = [23, 24, 25];

/** Statuses a form or row the letter relied on may hold while the letter waits for the SO (5/7: an earlier letter). */
const CLAIM_READY_STATUSES = [FORM_STATUS.UNDER_REVIEW_BY_MOHUA, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA];

/**
 * SFC and GTC: one document for every letter of the State, so the first approval settles them. Once an approval moved
 * one to 5 or 7 it can no longer be returned (ADR 0009); its history row names the letter whose approval did.
 */
const ACCEPTED_ONCE_FORMS: Readonly<Record<number, { historyCollection: string; formField: string }>> = {
  22: { historyCollection: 'xvifc_sfc_logs', formField: 'sfcStatusForm' },
  35: { historyCollection: 'xvifc_gtc_logs', formField: 'gtcForm' },
};

export const CLAIM_LETTER_ACCEPTED_ONCE_FORM_IDS: readonly number[] = Object.keys(ACCEPTED_ONCE_FORMS).map(Number);

/**
 * Why a State form can't be returned with this letter: an approval moved it to 5 or 7, the letter relied on an
 * exemption for it, or it is not at 15 for this letter (not one of its conditions, or another status).
 */
export type ClaimLetterStateFormLockReason = 'ACCEPTED' | 'EXEMPTED' | 'NOT_IN_REVIEW';

/** A State form the SO may pick in the return dialog, with whether it can still be returned. */
export interface ClaimLetterReturnableStateForm {
  formId: number;
  returnable: boolean;
  /** Null while returnable. */
  lockReason: ClaimLetterStateFormLockReason | null;
  /** "Claim Letter 1": the letter whose approval moved it to 5 or 7; null when not found or not ACCEPTED. */
  acceptedWithLetter: string | null;
  /** EXEMPTED through the State's own request (`DISCRETIONARY_STATE`): that request's id, for the SO to decide it. */
  stateExemptionId?: Types.ObjectId | null;
}

/** The note on a ULB form's log when the SO approves its claim letter. */
const SO_APPROVE_NOTE = 'Approved by the MoHUA Section Officer with the claim letter.';

/** A row form's own reason when the SO returned some of its rows and wrote nothing for the State. */
const ROW_FORM_RETURN_REMARK = "Some ULBs' rows were returned for correction; see each row's remark.";

/** Devolution Formula's formId: its claim child records the exact row each ULB's allocation came from. */
const DEVOLUTION_FORM_ID = 24;

/** Ids per write: keeps each `$in` small however many ULBs a letter holds. */
const WRITE_CHUNK_SIZE = 1000;

export interface ClaimLetterFormMoveSummary {
  /** Forms and rows actually moved to 5, keyed by formId. */
  moved: Record<number, number>;
}

/** One ULB the SO marked returned: its own forms, the State forms whose row for it reopens, and its remark. */
export interface ClaimLetterUlbReturn {
  ulbId: Types.ObjectId;
  ulbFormIds: number[];
  rowFormIds: number[];
  remark: string | null;
  /** Written on the ULB's own forms (Bank Account, DUR, Annual Accounts) so the ULB sees why. */
  decision: DecisionRecord;
}

/** What the SO sends back: each returned ULB's picks, and the State-wide forms (SFC, GTC). */
export interface ClaimLetterReturnSelection {
  ulbReturns: ClaimLetterUlbReturn[];
  stateFormIds: number[];
  stateRemark: string | null;
}

/** One form or row the return reopened, as the letter history records it. */
export interface ClaimLetterReturnedSource {
  formId: number;
  formDocumentId: Types.ObjectId;
  rowDocumentId: Types.ObjectId | null;
  ulbId: Types.ObjectId | null;
  remark: string;
  /** The return rejected an exemption request for this form rather than reopening it; frozen with the return. */
  exemption?: boolean;
}

interface SourceRef {
  formId: number;
  result: string;
  formDocumentId?: Types.ObjectId | null;
  rowDocumentId?: Types.ObjectId | null;
  exemptionId?: Types.ObjectId | null;
  exemptionKind?: string | null;
  statusAtEvaluation?: number | null;
}

interface CollectionIds {
  target: FormTarget;
  formIds: number[];
  /** Ids the guard checks: the forms the letter's frozen evidence relied on. */
  guard: Set<string>;
  /** Ids to move: the guarded ones plus the selected ULBs' forms found live. */
  write: Set<string>;
  /** Statuses the guard accepts and the write moves from. */
  statuses: Set<number>;
}

/** The enabled ULB sources for the letter's year, and each ULB formId's waiting statuses (ADR 0011). */
interface UlbWaiting {
  sources: IFormJson[];
  statuses: Map<number, number[]>;
}

interface LoadedLetter {
  stateId: Types.ObjectId;
  yearId: Types.ObjectId;
  stateSources: SourceRef[];
  children: { ulbId: Types.ObjectId; devolutionRowId: Types.ObjectId | null; eligibilitySources: SourceRef[] }[];
}

/**
 * Writes the status of the forms a claim letter was built from, in the caller's transaction.
 *
 * State forms and rows come from the evidence frozen on the letter (`PASSED` sources). ULB forms are found live,
 * per selected ULB, through the enabled form-json sources - the same collections the eligibility check reads - so
 * a letter built before a ULB form was configured as a condition still moves that ULB's form. The evidence-based
 * ones are also the lock guard: if any changed after the letter was submitted, the whole approval is refused.
 *
 * Every write is conditional on the form still sitting at its "waiting for a claim letter" status, so a
 * form already at 5 (an earlier letter moved it), exempted, or changed since is skipped, never overwritten.
 * One `updateMany` per collection, not one write per form. An exempted source has nothing to move.
 *
 * Every form or row it moves also gets one row in that form's own history collection, in the same transaction:
 * `SO_APPROVE` / `SO_RETURN` on the State forms, APPROVED / RETURNED at the MOHUA stage on the ULB forms. Only the
 * documents the write actually moved are logged. Devolution rows have no history collection.
 */
@Injectable()
export class ClaimLetterFormStatusService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(ClaimLetterBatch.name) private readonly batchModel: Model<ClaimLetterBatchDocument>,
    @InjectModel(ClaimLetterBatchUlb.name) private readonly batchUlbModel: Model<ClaimLetterBatchUlbDocument>,
    private readonly formJsonService: FormJsonService,
    private readonly adminWorkflowConfig: AdminWorkflowConfigService,
  ) {}

  /** SO approval: the letter's State and ULB forms (and rows) go from their waiting status to 5. */
  async moveFormsToMohuaReview(
    claimLetterId: Types.ObjectId,
    decision: DecisionRecord,
    session: ClientSession,
  ): Promise<ClaimLetterFormMoveSummary> {
    const letter = await this.loadLetter(claimLetterId, session);
    const waiting = await this.ulbWaiting(letter);
    const toStatus = FORM_STATUS.UNDER_REVIEW_BY_MOHUA;
    const userOid = decision.decidedBy.userId;
    const now = decision.decidedAt;
    const ctx = this.historyContext(true, toStatus, decision, null, claimLetterId, session);

    // Ids per collection: `guard` = forms the frozen evidence relied on, `write` = guard plus ULB forms found live.
    const byCollection = new Map<string, CollectionIds>();
    const rowIdsByFormId = new Map<number, Set<string>>();
    const exemptUlbForms = new Set<string>();
    const record = (source: SourceRef, ulbId?: Types.ObjectId) => {
      const target = FORM_TARGETS[source.formId];
      if (!target) return;
      if (source.result === 'EXEMPTED') {
        if (ulbId) exemptUlbForms.add(`${String(ulbId)}:${source.formId}`);
        return;
      }
      if (source.result !== 'PASSED') return;
      if (source.formDocumentId) {
        const entry = this.entryFor(byCollection, target, source.formId, waiting);
        entry.guard.add(String(source.formDocumentId));
        entry.write.add(String(source.formDocumentId));
      }
      if (source.rowDocumentId) this.add(rowIdsByFormId, source.formId, source.rowDocumentId);
    };
    letter.stateSources.forEach((source) => record(source));
    for (const child of letter.children) {
      child.eligibilitySources.forEach((source) => record(source, child.ulbId));
      // The Devolution row each selected ULB's allocation came from, recorded on the claim child.
      if (child.devolutionRowId) this.add(rowIdsByFormId, DEVOLUTION_FORM_ID, child.devolutionRowId);
    }

    await this.addSelectedUlbForms(letter, exemptUlbForms, byCollection, waiting, session);

    const rowMoves = [...rowIdsByFormId].flatMap(([formId, ids]) => {
      const { rowCollection, rowHistory, rowFromStatuses } = FORM_TARGETS[formId];
      if (!rowCollection) return [];
      const from = rowFromStatuses ?? [FORM_STATUS.UNDER_REVIEW_BY_SO];
      return [{ formId, rowCollection, rowHistory, from, ids: [...ids] }];
    });

    // Every guard runs before any write, so a refusal writes nothing.
    for (const { target, guard, statuses } of byCollection.values()) {
      await this.assertNotChanged(target.collection, target.statusField, [...statuses], [...guard], session);
    }
    for (const { rowCollection, from, ids } of rowMoves) {
      await this.assertNotChanged(rowCollection, 'rowStatus', from, ids, session);
    }

    const moved: Record<number, number> = {};
    for (const { target, formIds, write, statuses } of byCollection.values()) {
      const count = await this.updateStatus(
        target.collection,
        target.statusField,
        statuses.size === 1 ? [...statuses][0] : [...statuses],
        [...write],
        { ...target.buildSet(toStatus), updatedBy: userOid, updatedAt: now },
        session,
        undefined,
        target.history ? { writer: target.history, ctx } : undefined,
      );
      moved[formIds[0]] = (moved[formIds[0]] ?? 0) + count;
    }

    for (const { formId, rowCollection, rowHistory, from, ids } of rowMoves) {
      const count = await this.updateStatus(
        rowCollection,
        'rowStatus',
        from,
        ids,
        { rowStatus: toStatus, updatedBy: userOid, updatedAt: now },
        session,
        undefined,
        rowHistory && { writer: rowHistory, ctx },
      );
      moved[formId] = (moved[formId] ?? 0) + count;
    }

    return { moved };
  }

  /**
   * SO return: reopens (16) exactly what the SO marked, in the caller's transaction, and nothing else.
   * - A State-wide form (SFC, GTC) goes to 16 with the State remark.
   * - A row form (Elected Body, FC Unspent, Devolution) picked for a returned ULB: that ULB's row goes to 16 with the
   *   ULB's own remark, and the form goes to 16 too, because the State can only edit a row while its form is
   *   editable. Other ULBs' rows keep their status. A row form the letter recorded as exempted has no row to reopen.
   * - A returned ULB's own form goes from its waiting status (ADR 0011) to 16 with that ULB's decision; Annual Accounts also marks each
   *   State-approved document returned, since an approved document can't be re-uploaded.
   * Every write is conditional on the status the letter left it in, so a form changed since is not overwritten.
   * Returns what was reopened, for the letter history.
   */
  async returnFormsForCorrection(
    claimLetterId: Types.ObjectId,
    selection: ClaimLetterReturnSelection,
    decision: DecisionRecord,
    session: ClientSession,
  ): Promise<ClaimLetterReturnedSource[]> {
    const letter = await this.loadLetter(claimLetterId, session);
    const childByUlb = new Map(letter.children.map((child) => [String(child.ulbId), child]));
    const outsideLetter = selection.ulbReturns.filter((r) => !childByUlb.has(String(r.ulbId)));
    if (outsideLetter.length) {
      throw new BadRequestException(`${outsideLetter.length} returned ULB(s) are not in this claim letter.`);
    }

    const toStatus = FORM_STATUS.RETURNED_BY_SO;
    const audit = { updatedBy: decision.decidedBy.userId, updatedAt: decision.decidedAt };
    const returned: ClaimLetterReturnedSource[] = [];
    const passedSource = (formId: number) =>
      letter.stateSources.find((s) => s.formId === formId && s.result === 'PASSED' && s.formDocumentId);
    const ctxFor = (remark: string | null, by: DecisionRecord = decision) =>
      this.historyContext(false, toStatus, by, remark, claimLetterId, session);
    const returnStateForm = async (formId: number, formDocumentId: Types.ObjectId, remark: string | null) => {
      const target = FORM_TARGETS[formId];
      // SFC and GTC only while at 15 (ADR 0009); a row form follows its rows from 15, 5 or 7 (ADR 0007).
      const acceptedOnce = CLAIM_LETTER_ACCEPTED_ONCE_FORM_IDS.includes(formId);
      const moved = await this.updateStatus(
        target.collection,
        target.statusField,
        acceptedOnce ? [target.fromStatus] : [target.fromStatus, ...CLAIM_READY_STATUSES],
        [String(formDocumentId)],
        { ...target.buildSet(toStatus), ...target.buildReturnSet(remark, decision), ...audit },
        session,
        undefined,
        target.history ? { writer: target.history, ctx: ctxFor(remark) } : undefined,
      );
      if (acceptedOnce && !moved) {
        throw new ConflictException(
          'A State form picked for return was accepted with another claim letter meanwhile. Reload and try again.',
        );
      }
      returned.push(this.returnedRef(formId, formDocumentId, null, null, remark));
    };

    for (const formId of selection.stateFormIds) {
      if (!FORM_TARGETS[formId]) continue;
      const source = passedSource(formId);
      if (!source?.formDocumentId) {
        throw new BadRequestException(
          `Form ${formId} was not submitted as part of this claim letter (exempted), so it cannot be returned.`,
        );
      }
      await returnStateForm(formId, source.formDocumentId, selection.stateRemark);
    }

    for (const formId of CLAIM_LETTER_ROW_FORM_IDS) {
      const ulbReturns = selection.ulbReturns.filter((r) => r.rowFormIds.includes(formId));
      const source = passedSource(formId);
      if (!ulbReturns.length || !source?.formDocumentId) continue;
      const target = FORM_TARGETS[formId];
      const rowsReturned = returned.length;
      for (const ulbReturn of ulbReturns) {
        const child = childByUlb.get(String(ulbReturn.ulbId))!;
        const rowId =
          formId === DEVOLUTION_FORM_ID
            ? child.devolutionRowId
            : (child.eligibilitySources.find((s) => s.formId === formId)?.rowDocumentId ?? null);
        if (!rowId) continue;
        const remark = ulbReturn.remark;
        const count = await this.updateStatus(
          target.rowCollection!,
          'rowStatus',
          [...(target.rowFromStatuses ?? []), ...CLAIM_READY_STATUSES],
          [String(rowId)],
          { rowStatus: toStatus, ...(target.rowRemarkField && { [target.rowRemarkField]: remark }), ...audit },
          session,
          undefined,
          target.rowHistory && { writer: target.rowHistory, ctx: ctxFor(remark) },
        );
        if (count) returned.push(this.returnedRef(formId, source.formDocumentId, rowId, ulbReturn.ulbId, remark));
      }
      // The form follows its rows; its own reason points the State at them unless the SO wrote one for the State.
      if (returned.length > rowsReturned) {
        await returnStateForm(formId, source.formDocumentId, selection.stateRemark ?? ROW_FORM_RETURN_REMARK);
      }
    }

    const withUlbForms = selection.ulbReturns.filter((r) => r.ulbFormIds.length);
    if (withUlbForms.length) {
      const returnByUlb = new Map(withUlbForms.map((r) => [String(r.ulbId), r]));
      const exempt = new Set<string>();
      for (const { ulbId } of withUlbForms) {
        for (const s of childByUlb.get(String(ulbId))!.eligibilitySources) {
          if (s.result === 'EXEMPTED') exempt.add(`${String(ulbId)}:${s.formId}`);
        }
      }
      const formIds = [...new Set(withUlbForms.flatMap((r) => r.ulbFormIds))];
      const waiting = await this.ulbWaiting(letter);
      const live = await this.findWaitingUlbForms(
        letter,
        withUlbForms.map((r) => r.ulbId),
        formIds,
        waiting,
        session,
      );
      for (const form of live) {
        const ulbReturn = returnByUlb.get(String(form.ulbId));
        if (!ulbReturn?.ulbFormIds.includes(form.formId) || exempt.has(`${String(form.ulbId)}:${form.formId}`))
          continue;
        const count = await this.updateStatus(
          form.target.collection,
          form.target.statusField,
          form.status,
          [String(form.id)],
          {
            ...form.target.buildSet(toStatus),
            ...form.target.buildReturnSet(ulbReturn.remark, ulbReturn.decision),
            ...audit,
          },
          session,
          form.target.returnArrayFilters,
          form.target.history
            ? { writer: form.target.history, ctx: ctxFor(ulbReturn.remark, ulbReturn.decision) }
            : undefined,
        );
        if (count) returned.push(this.returnedRef(form.formId, form.id, null, form.ulbId, ulbReturn.remark));
      }
    }

    return returned;
  }

  private historyContext(
    approve: boolean,
    toStatus: number,
    decision: DecisionRecord,
    remark: string | null,
    claimLetterId: Types.ObjectId,
    session: ClientSession,
  ): HistoryContext {
    return {
      approve,
      toStatus,
      decision,
      remark,
      claimLetterId,
      connection: this.connection,
      session,
      labelsFor: (formId, yearId) => this.adminWorkflowConfig.getStatusLabelResolver(formId, yearId),
    };
  }

  private returnedRef(
    formId: number,
    formDocumentId: Types.ObjectId,
    rowDocumentId: Types.ObjectId | null,
    ulbId: Types.ObjectId | null,
    remark: string | null,
  ): ClaimLetterReturnedSource {
    return { formId, formDocumentId, rowDocumentId, ulbId, remark: remark || CLAIM_LETTER_RETURN_DEFAULT_REMARK };
  }

  /**
   * Adds each selected ULB's own forms that are waiting for a claim letter (see `findWaitingUlbForms`). A ULB the
   * letter recorded as exempt for a form keeps that form untouched. Only the frozen-evidence forms are guarded.
   */
  private async addSelectedUlbForms(
    letter: LoadedLetter,
    exemptUlbForms: Set<string>,
    byCollection: Map<string, CollectionIds>,
    waiting: UlbWaiting,
    session: ClientSession,
  ): Promise<void> {
    const ulbIds = letter.children.map((child) => child.ulbId);
    for (const form of await this.findWaitingUlbForms(letter, ulbIds, null, waiting, session)) {
      if (exemptUlbForms.has(`${String(form.ulbId)}:${form.formId}`)) continue;
      this.entryFor(byCollection, form.target, form.formId, waiting).write.add(String(form.id));
    }
  }

  /**
   * Each ULB formId's waiting statuses (ADR 0011): its gate's accepted statuses minus 5/7/12, plus whatever this
   * letter froze for that form (`statusAtEvaluation`), so a letter built before a gate change still passes.
   */
  private async ulbWaiting(letter: LoadedLetter): Promise<UlbWaiting> {
    const sources = await this.formJsonService.findEnabledClaimEligibilitySources(String(letter.yearId));
    const frozen = new Map<number, Set<number>>();
    for (const child of letter.children) {
      for (const s of child.eligibilitySources) {
        if (s.result !== 'PASSED' || typeof s.statusAtEvaluation !== 'number') continue;
        const set = frozen.get(s.formId) ?? new Set<number>();
        set.add(s.statusAtEvaluation);
        frozen.set(s.formId, set);
      }
    }
    const statuses = new Map<number, number[]>();
    for (const formJson of sources) {
      const formId = formJson.formId;
      const target = formId === undefined ? undefined : FORM_TARGETS[formId];
      if (!formId || !target?.ulb) continue;
      const base = claimWaitingStatuses(formJson.claimEligibility?.acceptedFormStatuses, [target.fromStatus]);
      // A form frozen at 5 or 7 was already claimed: the guard accepts it, but nothing moves it.
      const frozenWaiting = [...(frozen.get(formId) ?? [])].filter(isClaimWaitingStatus);
      statuses.set(formId, [...new Set([...base, ...frozenWaiting])]);
    }
    return { sources, statuses };
  }

  /**
   * The given ULBs' own forms waiting for a claim letter, found through the enabled ULB-level form-json sources
   * (collection, match and field names exactly as the eligibility check queries them), optionally limited to some
   * formIds.
   */
  private async findWaitingUlbForms(
    letter: LoadedLetter,
    ulbIds: Types.ObjectId[],
    onlyFormIds: number[] | null,
    waiting: UlbWaiting,
    session: ClientSession,
  ): Promise<{ formId: number; target: FormTarget; id: Types.ObjectId; ulbId: Types.ObjectId; status: number }[]> {
    if (ulbIds.length === 0) return [];
    const found: { formId: number; target: FormTarget; id: Types.ObjectId; ulbId: Types.ObjectId; status: number }[] =
      [];

    for (const formJson of waiting.sources) {
      const formId = formJson.formId;
      const config = formJson.claimEligibility;
      const target = formId === undefined ? undefined : FORM_TARGETS[formId];
      const source = config?.source;
      if (!formId || !config || !target?.ulb) continue;
      if (onlyFormIds && !onlyFormIds.includes(formId)) continue;
      if (!source?.collection || !source.fields?.ulb) continue;
      const accepted = new Set(waiting.statuses.get(formId) ?? [target.fromStatus]);

      const query: Record<string, unknown> = { ...source.match, [source.fields.ulb]: { $in: ulbIds } };
      if (claimSourceFiltersByDesignYear(config)) query[source.fields.designYear] = letter.yearId;
      if (source.fields.state) query[source.fields.state] = letter.stateId;

      const docs = await this.connection
        .collection(source.collection)
        .find(query, { projection: { [source.fields.ulb]: 1, [target.statusField]: 1 }, session })
        .toArray();
      for (const doc of docs) {
        const status = doc[target.statusField] as number;
        if (!accepted.has(status)) continue;
        found.push({
          formId,
          target,
          id: doc['_id'] as Types.ObjectId,
          ulbId: doc[source.fields.ulb] as Types.ObjectId,
          status,
        });
      }
    }
    return found;
  }

  /**
   * The last check of submit and the signed-letter upload, in their transaction after the per-State guard (ADR 0009):
   * the State forms the draft relied on are still at 15, 5 or 7. Both run their gate check before the transaction, so
   * an SO return of a State form that commits in between is caught here.
   */
  async assertStateFormsStillReady(claimLetterId: Types.ObjectId, session: ClientSession): Promise<void> {
    const sources = await this.loadStateSources(claimLetterId, session);
    const idsByCollection = new Map<string, { target: FormTarget; ids: string[] }>();
    for (const source of sources) {
      const target = FORM_TARGETS[source.formId];
      if (!target || source.result !== 'PASSED' || !source.formDocumentId) continue;
      const entry = idsByCollection.get(target.collection) ?? { target, ids: [] };
      entry.ids.push(String(source.formDocumentId));
      idsByCollection.set(target.collection, entry);
    }
    for (const { target, ids } of idsByCollection.values()) {
      if (await this.countChanged(target.collection, target.statusField, [target.fromStatus], ids, session)) {
        throw new ConflictException(
          'A State form changed while you were working on this letter. Reload and try again.',
        );
      }
    }
  }

  /** SFC and GTC as the SO's return dialog shows them: returnable only while at 15 (ADR 0009), else why not. */
  async describeReturnableStateForms(claimLetterId: Types.ObjectId): Promise<ClaimLetterReturnableStateForm[]> {
    const sources = await this.loadStateSources(claimLetterId);
    const locked = (
      formId: number,
      lockReason: ClaimLetterStateFormLockReason,
      acceptedWithLetter: string | null = null,
    ) => ({ formId, returnable: false, lockReason, acceptedWithLetter }) satisfies ClaimLetterReturnableStateForm;
    return Promise.all(
      CLAIM_LETTER_ACCEPTED_ONCE_FORM_IDS.map(async (formId): Promise<ClaimLetterReturnableStateForm> => {
        const source = sources.find((s) => s.formId === formId && s.result === 'PASSED' && s.formDocumentId);
        if (!source?.formDocumentId) {
          const exempted = sources.find((s) => s.formId === formId && s.result === 'EXEMPTED');
          if (!exempted) return locked(formId, 'NOT_IN_REVIEW');
          // The State's own request is the SO's to decide (mohua/claim-letters reads its live status).
          const stateExemptionId =
            exempted.exemptionKind === 'DISCRETIONARY_STATE' ? (exempted.exemptionId ?? null) : null;
          return { ...locked(formId, 'EXEMPTED'), stateExemptionId };
        }
        const target = FORM_TARGETS[formId];
        const form = await this.connection
          .collection(target.collection)
          .findOne({ _id: source.formDocumentId }, { projection: { [target.statusField]: 1 } });
        const status = form?.[target.statusField] as number | undefined;
        if (status === target.fromStatus)
          return { formId, returnable: true, lockReason: null, acceptedWithLetter: null };
        if (!(CLAIM_READY_STATUSES as readonly number[]).includes(status ?? -1)) return locked(formId, 'NOT_IN_REVIEW');
        return locked(formId, 'ACCEPTED', await this.findAcceptingLetter(formId, source.formDocumentId));
      }),
    );
  }

  /** The letter whose SO approval moved SFC or GTC on, from that form's latest `SO_APPROVE` history row. */
  private async findAcceptingLetter(formId: number, formDocumentId: Types.ObjectId): Promise<string | null> {
    const { historyCollection, formField } = ACCEPTED_ONCE_FORMS[formId];
    const row = await this.connection
      .collection(historyCollection)
      .findOne(
        { [formField]: formDocumentId, action: FormHistoryAction.SO_APPROVE },
        { sort: { changedAt: -1 }, projection: { 'data.claimLetter': 1 } },
      );
    const claimLetter = (row?.data as { claimLetter?: Types.ObjectId } | undefined)?.claimLetter;
    if (!claimLetter) return null;
    const letter = await this.batchModel
      .findById(claimLetter)
      .select('batchNumber resubmissionNumber')
      .lean<{ batchNumber: number; resubmissionNumber?: number } | null>()
      .exec();
    return letter ? claimLetterName(letter.batchNumber, letter.resubmissionNumber ?? 0) : null;
  }

  private async loadStateSources(claimLetterId: Types.ObjectId, session?: ClientSession): Promise<SourceRef[]> {
    const query = this.batchModel
      .findById(claimLetterId)
      .select(
        'stateEligibilitySources.formId stateEligibilitySources.result stateEligibilitySources.formDocumentId ' +
          'stateEligibilitySources.exemptionId stateEligibilitySources.exemptionKind',
      );
    if (session) query.session(session);
    const parent = await query.lean<{ stateEligibilitySources?: SourceRef[] } | null>().exec();
    if (!parent) throw new NotFoundException(`Claim letter ${String(claimLetterId)} not found`);
    return parent.stateEligibilitySources ?? [];
  }

  /** The letter's State sources and its children (selected ULB plus that ULB's frozen sources), ids only. */
  private async loadLetter(claimLetterId: Types.ObjectId, session: ClientSession): Promise<LoadedLetter> {
    const parent = await this.batchModel
      .findById(claimLetterId)
      .select(
        'state year stateEligibilitySources.formId stateEligibilitySources.result stateEligibilitySources.formDocumentId',
      )
      .session(session)
      .lean<{ state: Types.ObjectId; year: Types.ObjectId; stateEligibilitySources?: SourceRef[] }>()
      .exec();
    if (!parent) throw new NotFoundException(`Claim letter ${String(claimLetterId)} not found`);

    // Projected to the id fields only: the evidence blob on each source is large and not needed here.
    const cursor = this.batchUlbModel
      .find({ claimLetter: claimLetterId })
      .select(
        'ulbId devolutionSource.rowDocumentId eligibilitySources.formId eligibilitySources.result eligibilitySources.formDocumentId eligibilitySources.rowDocumentId eligibilitySources.statusAtEvaluation',
      )
      .session(session)
      .lean<{
        ulbId: Types.ObjectId;
        devolutionSource?: { rowDocumentId?: Types.ObjectId };
        eligibilitySources?: SourceRef[];
      }>()
      .cursor();
    const children: LoadedLetter['children'] = [];
    for await (const child of cursor) {
      children.push({
        ulbId: child.ulbId,
        devolutionRowId: child.devolutionSource?.rowDocumentId ?? null,
        eligibilitySources: child.eligibilitySources ?? [],
      });
    }

    return {
      stateId: parent.state,
      yearId: parent.year,
      stateSources: parent.stateEligibilitySources ?? [],
      children,
    };
  }

  /** Annual Accounts' two section forms share one collection, so ids (and waiting statuses) are grouped per collection. */
  private entryFor(
    map: Map<string, CollectionIds>,
    target: FormTarget,
    formId: number,
    waiting: UlbWaiting,
  ): CollectionIds {
    const entry = map.get(target.collection) ?? {
      target,
      formIds: [],
      guard: new Set<string>(),
      write: new Set<string>(),
      statuses: new Set<number>(),
    };
    if (!entry.formIds.includes(formId)) {
      entry.formIds.push(formId);
      const statuses = target.ulb ? (waiting.statuses.get(formId) ?? [target.fromStatus]) : [target.fromStatus];
      statuses.forEach((s) => entry.statuses.add(s));
    }
    map.set(target.collection, entry);
    return entry;
  }

  private add(into: Map<number, Set<string>>, formId: number, id: Types.ObjectId): void {
    const set = into.get(formId) ?? new Set<string>();
    set.add(String(id));
    into.set(formId, set);
  }

  /**
   * The claim lock guard for this move: a form the letter relied on must still be waiting at `fromStatus`, or
   * already past it (5 or 7, moved by an earlier letter). Anything else means it changed after the letter was
   * submitted (e.g. the State undid a ULB form's approval), so the whole approval is refused rather than
   * leaving a letter that claims a form no longer ready. A form or row that no longer exists (deleted, e.g. by a
   * re-upload) counts as changed too: the documents still in an accepted status are counted against the ids.
   */
  private async assertNotChanged(
    collection: string,
    statusField: string,
    fromStatuses: (number | null)[],
    ids: string[],
    session: ClientSession,
  ): Promise<void> {
    const changed = await this.countChanged(collection, statusField, fromStatuses, ids, session);
    if (changed > 0) {
      throw new ConflictException(
        `${changed} form(s) in this claim letter changed after it was submitted and are no longer ready. Return the letter to the State instead of approving it.`,
      );
    }
  }

  /** Ids no longer waiting at `fromStatuses` nor already at 5 / 7 (missing ones included). */
  private async countChanged(
    collection: string,
    statusField: string,
    fromStatuses: (number | null)[],
    ids: string[],
    session: ClientSession,
  ): Promise<number> {
    const target = this.connection.collection(collection);
    const accepted = [...fromStatuses, ...CLAIM_READY_STATUSES];
    const uniqueIds = [...new Set(ids)];
    let ready = 0;
    for (let i = 0; i < uniqueIds.length; i += WRITE_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + WRITE_CHUNK_SIZE).map((id) => new Types.ObjectId(id));
      ready += await target.countDocuments({ _id: { $in: chunk }, [statusField]: { $in: accepted } }, { session });
    }
    return uniqueIds.length - ready;
  }

  /**
   * The conditional status write. With `history`, the documents that match are read first (inside the transaction, so
   * they are exactly what the update moves), updated by id, and each gets one history row.
   */
  private async updateStatus(
    collection: string,
    statusField: string,
    fromStatus: number | (number | null)[],
    ids: string[],
    set: Record<string, unknown>,
    session: ClientSession,
    arrayFilters?: Record<string, unknown>[],
    history?: { writer: HistoryWriter; ctx: HistoryContext },
  ): Promise<number> {
    const target = this.connection.collection(collection);
    const statusFilter = Array.isArray(fromStatus) ? { $in: fromStatus } : fromStatus;
    let modified = 0;
    for (let i = 0; i < ids.length; i += WRITE_CHUNK_SIZE) {
      let chunk = ids.slice(i, i + WRITE_CHUNK_SIZE).map((id) => new Types.ObjectId(id));
      let moved: MovedDoc[] = [];
      if (history) {
        const projection = Object.fromEntries([statusField, ...history.writer.fields].map((field) => [field, 1]));
        const docs = await target
          .find({ _id: { $in: chunk }, [statusField]: statusFilter }, { projection, session })
          .toArray();
        if (!docs.length) continue;
        moved = docs.map((doc) => ({ doc, fromStatus: (doc[statusField] as number | null | undefined) ?? null }));
        chunk = docs.map((doc) => doc['_id'] as Types.ObjectId);
      }
      const result = await target.updateMany(
        { _id: { $in: chunk }, [statusField]: statusFilter },
        { $set: set },
        { session, ...(arrayFilters && { arrayFilters }) },
      );
      modified += result.modifiedCount;
      if (history && moved.length) {
        const rows = await history.writer.rows(moved, history.ctx);
        await this.connection.collection(history.writer.collection).insertMany(rows, { session });
      }
    }
    return modified;
  }
}
