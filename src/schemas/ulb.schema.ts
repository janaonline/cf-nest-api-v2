import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { CommonFile, CommonFileSchema } from 'src/schemas/common/file.schema';

@Schema()
export class GSDPEligibility {
  @Prop({ type: Boolean, default: false })
  eligible: boolean;

  @Prop({ type: Boolean, default: false })
  upload: boolean;
}

export const GSDPEligibilitySchema = SchemaFactory.createForClass(GSDPEligibility);

@Schema()
export class DulyElected {
  @Prop({ type: Boolean, default: false })
  eligible: boolean;

  @Prop({ type: Date })
  electedDate: Date;
}

export const DulyElectedSchema = SchemaFactory.createForClass(DulyElected);

@Schema({ _id: false })
export class Approval {
  // ULBs created by ADMIN are auto-approved (service sets 'APPROVED' at create time).
  // ULBs created by a STATE user start 'PENDING' until an ADMIN approves/rejects them.
  @Prop({ type: String, enum: ['PENDING', 'APPROVED', 'REJECTED'], default: 'APPROVED', index: true })
  status: 'PENDING' | 'APPROVED' | 'REJECTED';

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  submittedBy: Types.ObjectId | null;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  reviewedBy: Types.ObjectId | null;

  @Prop({ type: Date, default: null })
  reviewedAt: Date | null;

  @Prop({ default: '' })
  rejectReason: string;
}

export const ApprovalSchema = SchemaFactory.createForClass(Approval);

export const ULB_CLOSURE_REASONS = ['MERGER', 'SPLIT', 'DENOTIFIED'] as const;
export type UlbClosureReason = (typeof ULB_CLOSURE_REASONS)[number];

/**
 * Materialized access and exemption state for one ULB and year.
 * Once present, yearEnabled and disabledFormIds are the source of truth with no fallback.
 * Shape is enforced by YearAccessService, the sole writer of this field.
 */
export interface UlbYearAccessEntry {
  yearEnabled: boolean;
  yearId: Types.ObjectId | string;
  /** formIds exempted this year. formId not listed here defaults to mandatory. */
  disabledFormIds: number[];
}

@Schema({ timestamps: { createdAt: 'createdAt', updatedAt: 'modifiedAt' } })
export class Ulb {
  @Prop({ required: true, unique: true, index: true })
  code: string;

  @Prop({ required: true, unique: true, index: true })
  name: string;

  @Prop({ unique: true, index: true })
  slug: string;

  @Prop({ default: null, index: true })
  censusCode: string;

  @Prop({ default: null, index: true })
  sbCode: string;

  @Prop({ default: 0 })
  population: number;

  @Prop({ default: 0 })
  area: number;

  @Prop({ default: 0 })
  wards: number;

  @Prop({ type: Types.ObjectId, ref: 'UlbType', required: true })
  ulbType: Types.ObjectId;

  @Prop({ default: null })
  natureOfUlb: string;

  @Prop({ type: Boolean, default: false })
  isActive: boolean;

  @Prop({ type: Boolean, default: true })
  isPublish: boolean;

  @Prop({ type: Boolean, default: false })
  access_2021: boolean;

  @Prop({ type: Boolean, default: false })
  access_2122: boolean;

  @Prop({ type: Boolean, default: false })
  access_2223: boolean;

  @Prop({ type: Boolean, default: false })
  access_2324: boolean;

  @Prop({ type: Boolean, default: false })
  access_2425: boolean;

  @Prop({ type: Boolean, default: false })
  access_2526: boolean;

  // -- xvi-fc dynamic year access - docs: src/module/xvi-fc/common/services/CLAUDE.md ----
  /** Starting calendar year of the ULB's first participating design year. null = no restriction (sees every year). */
  @Prop({ type: Number, default: null })
  startYear!: number | null;

  /**
   * Sparse, lazily materialized year/form state keyed by design year (e.g. "2026-27").
   * Only the seed (startYear) entry is admin-managed; later years are derived by YearAccessService.
   * Uses a plain object so lean and hydrated documents behave consistently.
   */
  @Prop({ type: Object, default: () => ({}) })
  yearAccess!: Record<string, UlbYearAccessEntry>;

  /** Context for the admin's exemption decision. Informational only - never read by any logic. */
  @Prop({ type: String, enum: ['NEW_CONSTITUTION', 'SPLIT', 'MERGER', 'EXISTING_ULB_ONBOARDING'], default: null })
  registrationReason!: string | null;

  @Prop({ type: Types.ObjectId, ref: 'State', required: true })
  state: Types.ObjectId;

  // Owning Autonomous District Council (Assam). null = the State DMA reviews this ULB's forms.
  // Set by the platform Admin ("Assign ADC") or stamped from the ADC user who registers the ULB.
  @Prop({ type: Types.ObjectId, ref: 'Adc', default: null })
  adc: Types.ObjectId | null;

  @Prop({
    type: {
      lat: { type: String, default: '0.0' },
      lng: { type: String, default: '0.0' },
    },
    _id: false,
  })
  location: {
    lat: string;
    lng: string;
  };

  @Prop({ default: '' })
  district: string;

  @Prop({ default: '' })
  censusType: string;

  @Prop({ enum: ['YES', 'No'], default: 'No' })
  isUA: string;

  @Prop({ type: Types.ObjectId, ref: 'UA' })
  UA: Types.ObjectId;

  @Prop({ enum: ['YES', 'No'], default: 'No' })
  isMillionPlus: string;

  @Prop({ default: '' })
  amrut: string;

  @Prop({ default: '' })
  lgdCode: string;

  @Prop({ default: '' })
  population_source: string;

  @Prop({ default: '' })
  areaSource: string;

  @Prop({ default: '' })
  wardSource: string;

  @Prop({ default: '' })
  districtSoure: string;

  @Prop({ default: '' })
  creditRating: string;

  @Prop()
  keywords: string;

  @Prop({ default: '' })
  regionalName: string;

  // ── Constitution & legal basis ─────────────────────────────────────────────
  @Prop({ type: Date, default: null })
  dateOfConstitution: Date | null;

  @Prop({ default: '' })
  gazetteNotificationNumber: string;

  @Prop({ type: CommonFileSchema, default: null })
  gazetteNotificationFile: CommonFile | null;

  // ── Closure (merged / split / de-notified) ─────────────────────────────────
  /** Start calendar year of the first design year the ULB no longer participates in (2026 = 2026-27). null = open. */
  @Prop({ type: Number, default: null })
  closureYear!: number | null;

  @Prop({ type: String, enum: ULB_CLOSURE_REASONS, default: null })
  closureReason!: UlbClosureReason | null;

  /** Set only when closureReason is MERGER. */
  @Prop({ type: Types.ObjectId, ref: 'Ulb', default: null })
  mergedInto!: Types.ObjectId | null;

  /** The ULB this one was split from. Set only when registrationReason is SPLIT. */
  @Prop({ type: Types.ObjectId, ref: 'Ulb', default: null })
  splitFrom!: Types.ObjectId | null;

  /** Legal reference, e.g. "G.O.Ms.No.264 MA&UD (MA) Dept., Dt.03.12.2025". */
  @Prop({ default: '' })
  closureRemarks!: string;

  // ── Approval workflow ──────────────────────────────────────────────────────
  @Prop({ type: ApprovalSchema, default: () => ({}) })
  approval: Approval;

  @Prop({
    type: {
      '2023-24': GSDPEligibilitySchema,
      '2024-25': GSDPEligibilitySchema,
    },
    _id: false,
  })
  gsdp: {
    '2023-24': GSDPEligibility;
    '2024-25': GSDPEligibility;
  };

  @Prop({
    type: { '2023-24': DulyElectedSchema, '2024-25': DulyElectedSchema },
    _id: false,
  })
  dulyElected: {
    '2023-24': DulyElected;
    '2024-25': DulyElected;
  };
}

export type UlbDocument = Ulb & Document;
export const UlbSchema = SchemaFactory.createForClass(Ulb);

// Non-unique indexes
UlbSchema.index({ censusCode: 1 });
UlbSchema.index({ sbCode: 1 });

UlbSchema.index({ state: 1, isActive: 1 });
UlbSchema.index({ state: 1, 'approval.status': 1 });
UlbSchema.index({ mergedInto: 1 }, { partialFilterExpression: { mergedInto: { $type: 'objectId' } } });
UlbSchema.index({ state: 1, adc: 1 });
UlbSchema.index({ splitFrom: 1 }, { partialFilterExpression: { splitFrom: { $type: 'objectId' } } });
