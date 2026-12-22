import { ConflictException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { FormJsonConfigService } from 'src/master/form-json-config/form-json-config.service';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import {
  XviFcEligibilityExemption,
  XviFcEligibilityExemptionDocument,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import { UlbAccessInput, YearAccessInput, YearAccessService } from './year-access.service';

/** 'AUTOMATIC' (dynamic year access) and 'DISCRETIONARY' (STATE-filed, MoHUA-decided Request
 *  Exemption) are the two real sources. Kept as a union (not a bare boolean) so a future third
 *  source won't be a breaking signature change for callers of this service. */
export type ExemptionSource = 'AUTOMATIC' | 'DISCRETIONARY';

export interface ExemptionResolution {
  exempted: boolean;
  source: ExemptionSource | null;
}

const NOT_EXEMPT: ExemptionResolution = { exempted: false, source: null };

/** One `data[]` entry from a `XviFcEligibilityExemption` document, as relevant to a caller asking
 *  "does an open/decided discretionary request exist for this {ulb, year, formId}?" */
export interface DiscretionaryExemptionEntry {
  requestId: Types.ObjectId;
  /** Always one of FORM_STATUS.UNDER_REVIEW_BY_MOHUA / RETURNED_BY_MOHUA /
   *  SUBMISSION_ACKNOWLEDGED_BY_MOHUA — see XviFcEligibilityExemptionEntry's own doc-comment. */
  currentFormStatus: number;
  decidedAt: Date | null;
  mohuaRemarks: string | null;
}

type LeanExemptionDoc = {
  _id: Types.ObjectId;
  ulb: Types.ObjectId | null;
  data: { formId: number; currentFormStatus: number; decidedAt: Date | null; mohuaRemarks: string | null }[];
};

/**
 * Centralizes read-only exemption checks for (ulb, formId, designYear).
 * Returns exemption status and reason without duplicating lookup logic.
 * Uses YearAccessService.peekEntry only; never persists or materializes yearAccess entries.
 */
@Injectable()
export class ExemptionResolverService {
  constructor(
    private readonly yearAccessService: YearAccessService,
    private readonly formJsonConfigService: FormJsonConfigService,
    @InjectModel(XviFcEligibilityExemption.name)
    private readonly eligibilityExemptionModel: Model<XviFcEligibilityExemptionDocument>,
  ) {}

  /**
   * Resolves exemptions in bulk for multiple ULBs for one (year, formId) pair.
   * Reuses one formJsonConfig lookup and performs one read-only peekEntry per ULB.
   * Callers must batch-load ULBs rather than invoke this per ULB.
   */
  async resolveBulk(
    ulbs: UlbAccessInput[],
    year: YearAccessInput,
    formId: number,
  ): Promise<Map<string, ExemptionResolution>> {
    const result = new Map<string, ExemptionResolution>();
    if (ulbs.length === 0) return result;

    const formConfig = await this.formJsonConfigService.findByFormId(formId);
    if (!formConfig?.isApplicableForExemption) {
      for (const ulb of ulbs) result.set(String(ulb._id), NOT_EXEMPT);
      return result;
    }

    for (const ulb of ulbs) {
      const entry = await this.yearAccessService.peekEntry(ulb, year);
      const exempted = entry.yearEnabled && entry.disabledFormIds.includes(formId);
      result.set(String(ulb._id), exempted ? { exempted: true, source: 'AUTOMATIC' } : NOT_EXEMPT);
    }
    return result;
  }

  /**
   * Read-only lookup of the discretionary Request Exemption `data[]` entry (if any) for one
   * `{ulb, year, formId}` — used by callers that need to know whether a STATE has ever filed a
   * discretionary exemption request for this form, regardless of its outcome (Pending/Approved/
   * Rejected all return an entry; only "never requested" returns null).
   *
   * `ulbId: null` resolves the whole-state branch instead (a `ulb: null` document covering every
   * ULB in the state) — e.g. SFC Status (formId 22), which has no per-ULB submission at all.
   * Unlike a ULB id, `ulb: null` alone isn't unique to one state — every state's whole-state
   * exemption doc for a given year shares it — so `stateId` is required in that case (enforced
   * by the overload below) to scope the query correctly.
   */
  async resolveDiscretionary(
    ulbId: Types.ObjectId,
    yearId: Types.ObjectId,
    formId: number,
  ): Promise<DiscretionaryExemptionEntry | null>;
  async resolveDiscretionary(
    ulbId: null,
    yearId: Types.ObjectId,
    formId: number,
    stateId: Types.ObjectId,
  ): Promise<DiscretionaryExemptionEntry | null>;
  async resolveDiscretionary(
    ulbId: Types.ObjectId | null,
    yearId: Types.ObjectId,
    formId: number,
    stateId?: Types.ObjectId,
  ): Promise<DiscretionaryExemptionEntry | null> {
    const filter: Record<string, unknown> = { ulb: ulbId, year: yearId, 'data.formId': formId };
    if (ulbId === null) filter['state'] = stateId;

    const doc = await this.eligibilityExemptionModel
      .findOne(filter, { ulb: 1, data: 1 })
      .lean<LeanExemptionDoc>()
      .exec();
    return this.pickEntry(doc, formId);
  }

  /** Bulk variant of `resolveDiscretionary` for one (year, formId) pair across many ULBs — one
   *  query total, same batching shape as `resolveBulk`. */
  async resolveDiscretionaryBulk(
    ulbIds: Types.ObjectId[],
    yearId: Types.ObjectId,
    formId: number,
  ): Promise<Map<string, DiscretionaryExemptionEntry>> {
    const result = new Map<string, DiscretionaryExemptionEntry>();
    if (ulbIds.length === 0) return result;

    const docs = await this.eligibilityExemptionModel
      .find({ ulb: { $in: ulbIds }, year: yearId, 'data.formId': formId }, { ulb: 1, data: 1 })
      .lean<LeanExemptionDoc[]>()
      .exec();

    for (const doc of docs) {
      const entry = this.pickEntry(doc, formId);
      if (entry) result.set(String(doc.ulb), entry);
    }
    return result;
  }

  /**
   * Every per-ULB discretionary entry for one (year, formId), optionally of one State, keyed by ULB id.
   * One query; the set is small (only ULBs a State filed for), so list overlays use it instead of
   * passing every candidate ULB id.
   */
  async resolveDiscretionaryForYear(
    yearId: Types.ObjectId,
    formId: number,
    stateId?: Types.ObjectId | null,
  ): Promise<Map<string, DiscretionaryExemptionEntry>> {
    const filter: Record<string, unknown> = { ulb: { $ne: null }, year: yearId, 'data.formId': formId };
    if (stateId) filter['state'] = stateId;

    const docs = await this.eligibilityExemptionModel
      .find(filter, { ulb: 1, data: 1 })
      .lean<LeanExemptionDoc[]>()
      .exec();
    const result = new Map<string, DiscretionaryExemptionEntry>();
    for (const doc of docs) {
      const entry = this.pickEntry(doc, formId);
      if (entry) result.set(String(doc.ulb), entry);
    }
    return result;
  }

  /** The ULB page's banner fields for one (ulb, year, formId). */
  async resolveDiscretionaryDisplay(
    ulbId: Types.ObjectId,
    yearId: Types.ObjectId,
    formId: number,
  ): Promise<DiscretionaryExemptionDisplay> {
    const entry = await this.resolveDiscretionary(ulbId, yearId, formId);
    return toDiscretionaryDisplay(entry);
  }

  /**
   * Blocks a ULB write on a form while a discretionary exemption for it is under MoHUA review or
   * approved. The target form's own status is never changed by the exemption, so this is the only
   * block. 409, not 403: the UI logs the user out on any 403. `anyYear` is for a ONCE_EVER form (PFMS),
   * whose one record covers every year, so a request for any year blocks it.
   */
  async assertNoLiveDiscretionary(
    ulbId: Types.ObjectId,
    yearId: Types.ObjectId,
    formId: number,
    formLabel: string,
    options: { anyYear?: boolean } = {},
  ): Promise<void> {
    const entry = options.anyYear
      ? await this.resolveLiveDiscretionaryAnyYear(ulbId, formId)
      : await this.resolveDiscretionary(ulbId, yearId, formId);
    if (entry?.currentFormStatus === DISCRETIONARY_PENDING_STATUS) {
      throw new ConflictException(
        `${formLabel} cannot be edited while your State's exemption request for it is pending MoHUA review.`,
      );
    }
    if (entry?.currentFormStatus === DISCRETIONARY_APPROVED_STATUS) {
      throw new ConflictException(
        `${formLabel} is exempted by a MoHUA-approved exemption request; no submission is required.`,
      );
    }
  }

  /** This ULB's pending (preferred) or approved request for `formId` in any year, else null. */
  private async resolveLiveDiscretionaryAnyYear(
    ulbId: Types.ObjectId,
    formId: number,
  ): Promise<DiscretionaryExemptionEntry | null> {
    const docs = await this.eligibilityExemptionModel
      .find({ ulb: ulbId, 'data.formId': formId }, { ulb: 1, data: 1 })
      .lean<LeanExemptionDoc[]>()
      .exec();
    const live = docs
      .map((doc) => this.pickEntry(doc, formId))
      .filter((entry): entry is DiscretionaryExemptionEntry => !!entry);
    return (
      live.find((entry) => entry.currentFormStatus === DISCRETIONARY_PENDING_STATUS) ??
      live.find((entry) => entry.currentFormStatus === DISCRETIONARY_APPROVED_STATUS) ??
      null
    );
  }

  private pickEntry(doc: LeanExemptionDoc | null, formId: number): DiscretionaryExemptionEntry | null {
    const entry = doc?.data.find((e) => e.formId === formId);
    if (!entry) return null;
    return {
      requestId: doc!._id,
      currentFormStatus: entry.currentFormStatus,
      decidedAt: entry.decidedAt ? new Date(entry.decidedAt) : null,
      mohuaRemarks: entry.mohuaRemarks ?? null,
    };
  }
}

/** Re-exported for callers that want to compare a `DiscretionaryExemptionEntry.currentFormStatus`
 *  without importing the shared constants module directly. */
export const DISCRETIONARY_PENDING_STATUS = FORM_STATUS.UNDER_REVIEW_BY_MOHUA;
export const DISCRETIONARY_APPROVED_STATUS = FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA;
export const DISCRETIONARY_REJECTED_STATUS = FORM_STATUS.RETURNED_BY_MOHUA;
/** What a claim counts as exempt: a request under MoHUA review or approved, never a rejected one. */
export const DISCRETIONARY_COUNTED_STATUSES: readonly number[] = [
  DISCRETIONARY_PENDING_STATUS,
  DISCRETIONARY_APPROVED_STATUS,
];

/** A discretionary entry's status as the ULB page and the State's ULB list show it. */
export type DiscretionaryExemptionStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
export const DISCRETIONARY_EXEMPTION_STATUS_VALUES: readonly DiscretionaryExemptionStatus[] = [
  'PENDING',
  'APPROVED',
  'REJECTED',
];

export interface DiscretionaryExemptionDisplay {
  exemptionStatus: DiscretionaryExemptionStatus | null;
  /** MoHUA's (or the SO's) remark, only for a rejected entry. */
  exemptionMohuaRemarks: string | null;
}

export function toDiscretionaryDisplay(entry: DiscretionaryExemptionEntry | null): DiscretionaryExemptionDisplay {
  switch (entry?.currentFormStatus) {
    case DISCRETIONARY_PENDING_STATUS:
      return { exemptionStatus: 'PENDING', exemptionMohuaRemarks: null };
    case DISCRETIONARY_APPROVED_STATUS:
      return { exemptionStatus: 'APPROVED', exemptionMohuaRemarks: null };
    case DISCRETIONARY_REJECTED_STATUS:
      return { exemptionStatus: 'REJECTED', exemptionMohuaRemarks: entry.mohuaRemarks };
    default:
      return { exemptionStatus: null, exemptionMohuaRemarks: null };
  }
}

/** ULB ids per discretionary status, for a State list's overlay. */
export interface DiscretionaryOverlayIds {
  pending: Types.ObjectId[];
  approved: Types.ObjectId[];
  rejected: Types.ObjectId[];
}

export function splitDiscretionaryByStatus(entries: Map<string, DiscretionaryExemptionEntry>): DiscretionaryOverlayIds {
  const ids: DiscretionaryOverlayIds = { pending: [], approved: [], rejected: [] };
  const bucketOf: Record<DiscretionaryExemptionStatus, keyof DiscretionaryOverlayIds> = {
    PENDING: 'pending',
    APPROVED: 'approved',
    REJECTED: 'rejected',
  };
  for (const [ulbId, entry] of entries) {
    const { exemptionStatus } = toDiscretionaryDisplay(entry);
    if (exemptionStatus) ids[bucketOf[exemptionStatus]].push(new Types.ObjectId(ulbId));
  }
  return ids;
}

/**
 * Aggregation expression for a list row's `exemptionStatus`, same rule as Annual Accounts' overlay:
 * pending and approved always show; rejected only while the ULB hasn't started the form (once it
 * has, its real status shows). The row's real `formStatus` is never changed.
 */
export function discretionaryOverlayExpr(
  ids: DiscretionaryOverlayIds,
  ulbIdPath: string,
  realStatusPath: string,
): Record<string, unknown> {
  return {
    $switch: {
      branches: [
        { case: { $in: [ulbIdPath, ids.pending] }, then: 'PENDING' },
        { case: { $in: [ulbIdPath, ids.approved] }, then: 'APPROVED' },
        {
          case: { $and: [{ $in: [ulbIdPath, ids.rejected] }, { $eq: [realStatusPath, FORM_STATUS.NOT_STARTED] }] },
          then: 'REJECTED',
        },
      ],
      default: null,
    },
  };
}

/**
 * A list's status filter: rows without an exemption overlay by real status, plus rows with one by
 * `exemptionStatus`. Either alone works; both together are OR-ed (one stat card can hold both).
 * Null when nothing is filtered.
 */
export function statusOrExemptionMatch(
  statuses: readonly number[] | null | undefined,
  exemptionStatuses: readonly DiscretionaryExemptionStatus[] | null | undefined,
): Record<string, unknown> | null {
  const or: Record<string, unknown>[] = [];
  if (statuses?.length) or.push({ exemptionStatus: null, formStatus: { $in: statuses } });
  if (exemptionStatuses?.length) or.push({ exemptionStatus: { $in: exemptionStatuses } });
  return or.length ? { $or: or } : null;
}

/** Splits a `$group` on `{ $ifNull: ['$exemptionStatus', '$formStatus'] }` into real-status and exemption counts. */
export function splitOverlayCounts(groups: { _id: number | string; count: number }[]): {
  byStatus: Map<number, number>;
  exemptionCounts: Record<DiscretionaryExemptionStatus, number>;
} {
  const byStatus = new Map<number, number>();
  const exemptionCounts: Record<DiscretionaryExemptionStatus, number> = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
  for (const g of groups) {
    if (typeof g._id === 'string') {
      if (g._id in exemptionCounts) exemptionCounts[g._id as DiscretionaryExemptionStatus] += g.count;
    } else {
      byStatus.set(g._id, g.count);
    }
  }
  return { byStatus, exemptionCounts };
}
