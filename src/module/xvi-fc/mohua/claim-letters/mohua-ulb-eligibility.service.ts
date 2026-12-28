import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { FORM_STATUS, getFormStatusLabel } from 'src/common/constants/form-status.constants';
import { escapeRegex } from 'src/common/utils/regex.util';
import { RedisService } from 'src/core/services/redis/redis.service';
import { ExpectedUlbSetService } from 'src/module/xvi-fc/common/services/expected-ulb-set.service';
import { criterionColumn } from 'src/module/xvi-fc/state/claim-letter/helpers/claim-letter-letter.helpers';
import { ClaimLetterDocumentService } from 'src/module/xvi-fc/state/claim-letter/services/document/claim-letter-document.service';
import { ClaimLetterEligibilityService } from 'src/module/xvi-fc/state/claim-letter/services/eligibility/claim-letter-eligibility.service';
import { State } from 'src/schemas/state.schema';
import { Year } from 'src/schemas/year.schema';
import { ClaimLetterBatch } from 'src/schemas/xvi-fc/state/claim-letter-batch.schema';
import { ClaimLetterUlbLock } from 'src/schemas/xvi-fc/state/claim-letter-ulb-lock.schema';
import {
  ExemptionRequestDetailsService,
  exemptionRequestKey,
} from '../request-exemption/exemption-request-details.service';
import {
  MOHUA_CLAIM_LETTERS_INSTALLMENT,
  MOHUA_CLAIM_LETTERS_LISTED_STATUSES,
  MOHUA_ULB_ELIGIBILITY_CACHE_TTL_SECONDS,
  MOHUA_ULB_ELIGIBILITY_REFRESH_FLOOR_SECONDS,
  MOHUA_ULB_ELIGIBILITY_DEFAULT_LIMIT,
  MOHUA_ULB_ELIGIBILITY_DRAFT_LABEL,
  MOHUA_ULB_ELIGIBILITY_FILTERS,
  MOHUA_ULB_ELIGIBILITY_LETTER_STATUSES,
  MOHUA_ULB_ELIGIBILITY_NO_ALLOCATION,
  MOHUA_ULB_ELIGIBILITY_NO_ALLOCATION_LABEL,
  type MohuaUlbEligibilityBucket,
} from './mohua-claim-letters.constants';
import type { GetMohuaUlbEligibilityQueryDto } from './mohua-claim-letters-query.dto';
import type {
  MohuaUlbEligibility,
  MohuaUlbEligibilityBatch,
  MohuaUlbEligibilityBuild,
  MohuaUlbEligibilityBuildRow,
} from './mohua-claim-letters.types';
import { AutoExemptionDetailsService } from './auto-exemption-details.service';
import {
  autoFormId,
  buildBatchOptions,
  buildColumnOptions,
  buildLiveConditionCell,
  countBy,
  matchesUlbEligibilityQuery,
  noUlbHasStarted,
  parseCellFilters,
  requestFormId,
  rowBucket,
  sortUlbEligibilityRows,
  ulbExemptionStatuses,
  type MohuaUlbEligibilityJoinedRow,
  type UlbEligibilityMatchers,
} from './mohua-ulb-eligibility.helpers';
import {
  clearMohuaUlbEligibilityCache,
  mohuaUlbEligibilityCacheEnv,
  mohuaUlbEligibilityCacheKey,
  readMohuaUlbEligibilityGeneration,
} from './mohua-ulb-eligibility.cache';

const BUCKET_COUNT_KEY: Record<MohuaUlbEligibilityBucket, keyof MohuaUlbEligibility['counts']['buckets']> = {
  ELIGIBLE: 'eligible',
  EXEMPTION: 'exemption',
  INELIGIBLE: 'ineligible',
};

/**
 * MoHUA's live view of every ULB in a State: eligible or not, why, and which letter holds it. The condition check runs
 * over the whole State and is cached 15 minutes (filters, counts and totals need every row). The letter holding each
 * ULB is read live on every request.
 */
@Injectable()
export class MohuaUlbEligibilityService {
  private readonly logger = new Logger(MohuaUlbEligibilityService.name);
  private readonly env: string;
  /** One build per State and cache generation in this process; requests made together share it. */
  private readonly builds = new Map<string, Promise<MohuaUlbEligibilityBuild>>();

  constructor(
    @InjectModel(State.name) private readonly stateModel: Model<State>,
    @InjectModel(Year.name) private readonly yearModel: Model<Year>,
    @InjectModel(ClaimLetterBatch.name) private readonly batchModel: Model<ClaimLetterBatch>,
    @InjectModel(ClaimLetterUlbLock.name) private readonly lockModel: Model<ClaimLetterUlbLock>,
    private readonly eligibilityService: ClaimLetterEligibilityService,
    private readonly expectedUlbSetService: ExpectedUlbSetService,
    private readonly documentService: ClaimLetterDocumentService,
    private readonly redis: RedisService,
    config: ConfigService,
    private readonly exemptionRequests: ExemptionRequestDetailsService,
    private readonly autoExemptions: AutoExemptionDetailsService,
  ) {
    this.env = mohuaUlbEligibilityCacheEnv(config);
  }

  async getUlbEligibility(
    stateId: string,
    yearId: string,
    installment: number,
    query: GetMohuaUlbEligibilityQueryDto,
  ): Promise<MohuaUlbEligibility> {
    if (installment !== MOHUA_CLAIM_LETTERS_INSTALLMENT) {
      throw new NotFoundException(`Installment ${installment} is not supported yet`);
    }
    const [build, batchByUlbId] = await Promise.all([
      this.getBuild(stateId, yearId, query.refresh === true),
      this.resolveHoldingLetters(stateId, yearId),
    ]);

    const joined: MohuaUlbEligibilityJoinedRow[] = build.rows.map((row) => ({
      row,
      batch: batchByUlbId.get(row.ulbId) ?? null,
    }));
    const contains = (text: string | undefined) => (text?.trim() ? new RegExp(escapeRegex(text.trim()), 'i') : null);
    const match: UlbEligibilityMatchers = {
      search: contains(query.search),
      name: contains(query.name),
      code: contains(query.code),
      cells: parseCellFilters(query.cell, build.columns),
    };
    const filtered = joined.filter((r) => matchesUlbEligibilityQuery(r, query, match));
    // Filtered first, then sorted, then paged, so every page follows the same order.
    if (query.sortBy) sortUlbEligibilityRows(filtered, query.sortBy, query.sortOrder);

    const limit = query.limit ?? MOHUA_ULB_ELIGIBILITY_DEFAULT_LIMIT;
    const totalPages = Math.max(1, Math.ceil(filtered.length / limit));
    const page = Math.min(query.page ?? 1, totalPages);
    const offset = (page - 1) * limit;
    const allocationTotal = filtered.reduce((sum, { row }) => sum + (row.allocation ?? 0), 0);
    const held = joined.flatMap(({ batch }) => (batch ? [batch] : []));
    const eligible = build.rows.filter((r) => r.eligible).length;
    const buckets = { eligible: 0, exemption: 0, ineligible: 0 };
    for (const row of build.rows) buckets[BUCKET_COUNT_KEY[rowBucket(row)]]++;
    const pageRows = filtered.slice(offset, offset + limit);
    // Read live for this page only: the details carry signed links, so they stay out of the cached build.
    const [requests, autoExemptions] = await Promise.all([
      this.exemptionRequests.resolve(
        yearId,
        pageRows.flatMap(({ row }) =>
          row.requestFormIds.flatMap((formId) => (formId === null ? [] : [{ ulbId: row.ulbId, formId }])),
        ),
      ),
      this.autoExemptions.resolve(
        pageRows.map(({ row }) => ({ ulbId: row.ulbId, formIds: row.autoFormIds.filter((id) => id !== null) })),
      ),
    ]);

    return {
      asOn: build.asOn,
      stateName: build.stateName,
      designYearLabel: build.designYearLabel,
      installment,
      stateGate: build.stateGate,
      noneStarted: build.noneStarted,
      columns: build.columns,
      conditions: [
        ...build.columns.map((c) => ({ key: c.key, label: c.label })),
        { key: MOHUA_ULB_ELIGIBILITY_NO_ALLOCATION, label: MOHUA_ULB_ELIGIBILITY_NO_ALLOCATION_LABEL },
      ],
      columnOptions: buildColumnOptions(build.columns, joined, filtered, query, match),
      batchOptions: buildBatchOptions(joined, filtered, query, match),
      counts: {
        total: build.rows.length,
        eligible,
        ineligible: build.rows.length - eligible,
        buckets,
        exemptionStatuses: countBy(build.rows.flatMap((r) => r.exemptionStatuses)).map(({ key, count }) => ({
          status: key,
          count,
        })),
        inLetter: held.length,
        notInLetter: build.rows.length - held.length,
        eligibleNotInLetter: joined.filter(({ row, batch }) => row.eligible && !batch).length,
        batches: countBy(held.map((b) => b.batchNumber)).map(({ key, count }) => ({ batchNumber: key, count })),
        letterStatuses: countBy(held.map((b) => b.status)).map(({ key, count }) => ({ status: key, count })),
      },
      totals: { tied: allocationTotal / 2, untied: allocationTotal / 2 },
      items: pageRows.map(({ row, batch }, i) => {
        const half = row.allocation === null ? null : row.allocation / 2;
        return {
          slNo: offset + i + 1,
          ulbId: row.ulbId,
          name: row.name,
          censusCode: row.censusCode,
          sbCode: row.sbCode,
          tied: half,
          untied: half,
          cells: row.cells,
          amounts: row.amounts,
          flags: row.flags,
          details: row.details,
          eligible: row.eligible,
          failedConditions: row.failedConditions,
          exemptionStatuses: row.exemptionStatuses,
          requests: row.requestFormIds.map((formId) =>
            formId === null ? null : (requests.get(exemptionRequestKey(row.ulbId, formId)) ?? null),
          ),
          autoExemptCells: row.autoFormIds.map((formId) => formId !== null),
          autoExemption: autoExemptions.get(row.ulbId) ?? null,
          batch,
        };
      }),
      pagination: { page, limit, total: filtered.length, totalPages },
    };
  }

  /** After a MoHUA decision commits; not awaited (see `clearMohuaUlbEligibilityCache`). */
  clearCache(stateId: string, yearId: string): void {
    clearMohuaUlbEligibilityCache(this.redis, this.env, stateId, yearId);
  }

  /**
   * The generation is read before the build's queries start. A clear while it runs (on any instance) bumps it, so the
   * build's older rows are returned but not cached, and later requests start a new build rather than join this one. A
   * clear between the check and the write is caught by the second check, which drops what was written. A failed
   * generation read counts as a change, since it can't tell "never cleared" from "just cleared".
   */
  private async getBuild(stateId: string, yearId: string, refresh: boolean): Promise<MohuaUlbEligibilityBuild> {
    const key = mohuaUlbEligibilityCacheKey(this.env, stateId, yearId);
    const cached = await this.readCache(key);
    const ageSeconds = cached ? (Date.now() - Date.parse(cached.asOn)) / 1000 : Infinity;
    if (cached && (!refresh || ageSeconds < MOHUA_ULB_ELIGIBILITY_REFRESH_FLOOR_SECONDS)) return cached;

    const generation = await readMohuaUlbEligibilityGeneration(this.redis, key);
    // Unknown generation: it may be a build from before a clear, so this request neither joins one nor caches.
    if (generation === undefined) return this.build(stateId, yearId);
    const runKey = `${key}#${generation ?? ''}`;
    let pending = this.builds.get(runKey);
    if (!pending) {
      const unchanged = async () => {
        const now = await readMohuaUlbEligibilityGeneration(this.redis, key);
        return now !== undefined && now === generation;
      };
      pending = this.build(stateId, yearId)
        .then(async (built) => {
          if (await unchanged()) {
            await this.writeCache(key, built);
            if (!(await unchanged())) await this.dropCache(key);
          }
          return built;
        })
        .finally(() => this.builds.delete(runKey));
      this.builds.set(runKey, pending);
    }
    return pending;
  }

  /** Redis is only a cache here: if it fails, the page is built without it rather than failing. */
  private async readCache(key: string): Promise<MohuaUlbEligibilityBuild | null> {
    try {
      const cached = await this.redis.get(key);
      return cached === null ? null : (JSON.parse(cached) as MohuaUlbEligibilityBuild);
    } catch (error) {
      this.logger.warn(`ULB eligibility cache read failed for ${key}: ${(error as Error).message}`);
      return null;
    }
  }

  private async writeCache(key: string, built: MohuaUlbEligibilityBuild): Promise<void> {
    try {
      await this.redis.set(key, JSON.stringify(built), MOHUA_ULB_ELIGIBILITY_CACHE_TTL_SECONDS);
    } catch (error) {
      this.logger.warn(`ULB eligibility cache write failed for ${key}: ${(error as Error).message}`);
    }
  }

  private async dropCache(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch (error) {
      this.logger.warn(`ULB eligibility cache drop failed for ${key}: ${(error as Error).message}`);
    }
  }

  /** Fixed queries, run together: the State's expected ULBs, the State gate, allocations, unspent amounts, and every
   *  ULB-level condition (the fresh check the letter's annexure runs, since the cell text needs each criterion). */
  private async build(stateId: string, yearId: string): Promise<MohuaUlbEligibilityBuild> {
    const installment = MOHUA_CLAIM_LETTERS_INSTALLMENT;
    // The data's time, not the finish: a later stamp would let Refresh's floor keep rows older than a decision.
    const asOn = new Date().toISOString();
    const expectedPromise = this.expectedUlbSetService.resolve(stateId, yearId);
    const [stateDoc, yearDoc, expected, gate, allocations, unspent, eligibility] = await Promise.all([
      this.stateModel.findById(stateId).select('name').lean<{ name: string } | null>().exec(),
      this.yearModel.findById(yearId).select('year').lean<{ year: string } | null>().exec(),
      expectedPromise,
      this.eligibilityService.evaluateStateLevelGate(stateId, yearId, installment),
      this.eligibilityService.resolveDevolutionAllocations(stateId, yearId, installment),
      this.documentService.resolveUnspentAmounts(new Types.ObjectId(stateId), new Types.ObjectId(yearId)),
      expectedPromise.then((ulbs) =>
        this.eligibilityService.resolveUlbLevelEligibility(
          stateId,
          yearId,
          installment,
          ulbs.map((u) => u.ulbId),
        ),
      ),
    ]);
    if (!stateDoc) throw new NotFoundException(`State ${stateId} not found`);
    if (!yearDoc) throw new NotFoundException(`Year ${yearId} not found`);

    const criteria = eligibility.perCriterion;
    const rows: MohuaUlbEligibilityBuildRow[] = expected.map((ulb) => {
      const conditionCells = criteria.map((c) => buildLiveConditionCell(c, ulb.ulbId, unspent.get(ulb.ulbId) ?? 0));
      const allocation = allocations.get(ulb.ulbId)?.allocatedAmount ?? null;
      const failedConditions = criteria.filter((c) => c.buckets.get(ulb.ulbId) === 'INELIGIBLE').map((c) => c.type);
      if (allocation === null) failedConditions.push(MOHUA_ULB_ELIGIBILITY_NO_ALLOCATION);
      return {
        ulbId: ulb.ulbId,
        name: ulb.name,
        censusCode: ulb.censusCode,
        sbCode: ulb.sbCode,
        allocation,
        cells: conditionCells.map((c) => c.text),
        amounts: conditionCells.map((c) => c.amount),
        flags: conditionCells.map((c) => c.flag),
        details: conditionCells.map((c) => c.detail),
        eligible: failedConditions.length === 0,
        failedConditions,
        exemptionStatuses: ulbExemptionStatuses(criteria, ulb.ulbId),
        requestFormIds: criteria.map((c) => requestFormId(c, ulb.ulbId)),
        autoFormIds: criteria.map((c) => autoFormId(c, ulb.ulbId)),
      };
    });
    // In the toggle's order (eligible, exemption, ineligible), each A to Z. Sorted once per build, so requests reuse it.
    const order = (row: MohuaUlbEligibilityBuildRow) => MOHUA_ULB_ELIGIBILITY_FILTERS.indexOf(rowBucket(row));
    rows.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));

    return {
      asOn,
      stateName: stateDoc.name,
      designYearLabel: yearDoc.year,
      stateGate: {
        passed: gate.passed,
        failedConditions: gate.sources
          .filter((s) => s.result === 'FAILED')
          .map((s) => ({
            label: s.displayLabel ?? s.formType,
            statusLabel: getFormStatusLabel(s.statusAtEvaluation ?? FORM_STATUS.NOT_STARTED),
          })),
      },
      noneStarted: noUlbHasStarted(
        criteria,
        expected.map((u) => u.ulbId),
      ),
      // The letter's header without its unit: the portal page has its own amount units.
      columns: criteria.map((c) => ({
        key: c.type,
        label: c.label,
        header: c.letterColumnLabel,
        kind: criterionColumn(c).kind,
      })),
      rows,
    };
  }

  /**
   * The letter holding each ULB: its lock, then the letter. Two queries; returned letters hold no locks. A return or
   * discard can commit between the two reads, so the letter query keeps only letters that still hold ULBs. A letter
   * still being built holds locks before it is READY and may yet be rolled back, so it isn't shown as a draft.
   */
  private async resolveHoldingLetters(stateId: string, yearId: string): Promise<Map<string, MohuaUlbEligibilityBatch>> {
    const locks = await this.lockModel
      .find({
        state: new Types.ObjectId(stateId),
        year: new Types.ObjectId(yearId),
        installment: MOHUA_CLAIM_LETTERS_INSTALLMENT,
        lockState: { $in: ['ACTIVE', 'ACKNOWLEDGED'] },
      })
      .select('ulbId claimLetter')
      .lean<{ ulbId: Types.ObjectId; claimLetter: Types.ObjectId }[]>()
      .exec();
    if (!locks.length) return new Map();

    const letterIds = [...new Set(locks.map((l) => String(l.claimLetter)))];
    const letters = await this.batchModel
      .find({
        _id: { $in: letterIds.map((id) => new Types.ObjectId(id)) },
        currentFormStatus: { $in: MOHUA_ULB_ELIGIBILITY_LETTER_STATUSES },
        isAbandoned: false,
        assemblyStatus: 'READY',
      })
      .select('batchNumber currentFormStatus')
      .lean<{ _id: Types.ObjectId; batchNumber: number; currentFormStatus: number }[]>()
      .exec();
    const letterById = new Map(letters.map((l) => [String(l._id), l]));

    const result = new Map<string, MohuaUlbEligibilityBatch>();
    for (const lock of locks) {
      const letter = letterById.get(String(lock.claimLetter));
      if (!letter) continue;
      const status = letter.currentFormStatus;
      result.set(String(lock.ulbId), {
        claimLetterId: String(letter._id),
        batchNumber: letter.batchNumber,
        status,
        statusLabel:
          status === FORM_STATUS.IN_PROGRESS ? MOHUA_ULB_ELIGIBILITY_DRAFT_LABEL : getFormStatusLabel(status),
        linkable: MOHUA_CLAIM_LETTERS_LISTED_STATUSES.includes(status),
      });
    }
    return result;
  }
}
