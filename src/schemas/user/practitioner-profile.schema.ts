import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

// ─── Option lists (TS-1625, from the design prototype) ─────────────────────────

export const PRACTITIONER_QUALIFICATIONS = [
  'Chartered Accountant',
  'Cost Accountant',
  'Public Finance Consultant',
  'Economics, Commerce, Business Administration, or Management Graduate',
  'Retired Government Officer',
  'Other',
] as const;
export type PractitionerQualification = (typeof PRACTITIONER_QUALIFICATIONS)[number];
export const CHARTERED_ACCOUNTANT: PractitionerQualification = 'Chartered Accountant';

/**
 * The follow-up question a qualification asks. EDUCATION: highest educational qualification + the
 * awarding university/institution. DESIGNATION: highest/last held designation. CA asks for the ICAI
 * number instead; the rest ask nothing.
 */
export const QUALIFICATION_FOLLOW_UP: Partial<Record<PractitionerQualification, 'EDUCATION' | 'DESIGNATION'>> = {
  'Public Finance Consultant': 'EDUCATION',
  'Economics, Commerce, Business Administration, or Management Graduate': 'EDUCATION',
  'Retired Government Officer': 'DESIGNATION',
};

/** Areas of expertise, also used for each work block's "Area(s) of work". `Other` needs its own text. */
export const PRACTITIONER_AREAS = [
  'Municipal Accounts',
  'Own Source Revenue Augmentation',
  'Enhancement of Property Tax',
  'Enhancement of User Charges',
  'Municipal Budgeting',
  'Bond Issuance',
  'Raising loans and Debt Servicing',
  'Enabling Digitisation of accounts',
  'GIS mapping',
] as const;
export const OTHER_AREA = 'Other';
export const PRACTITIONER_AREA_VALUES = [...PRACTITIONER_AREAS, OTHER_AREA] as const;
export type PractitionerArea = (typeof PRACTITIONER_AREA_VALUES)[number];

export const PRACTITIONER_ENGAGEMENTS = ['Full-time embedded expert', 'Part-time advisory'] as const;
export type PractitionerEngagement = (typeof PRACTITIONER_ENGAGEMENTS)[number];

/** Work-with-ULB blocks: State 1 (required), State 2 and 3 (optional, one State each), Others (optional, many States). */
export const WORK_BLOCK_SLOTS = ['STATE_1', 'STATE_2', 'STATE_3', 'OTHERS'] as const;
export type WorkBlockSlot = (typeof WORK_BLOCK_SLOTS)[number];

/** Field limits, shared by the DTOs and this schema so the two cannot drift. */
export const PRACTITIONER_LIMITS = {
  name: { min: 3, max: 100 },
  qualificationDetail: { min: 2, max: 200 },
  institution: { min: 2, max: 200 },
  firm: { max: 200 },
  city: { max: 100 },
  areasOther: { min: 2, max: 100 },
  yearsOfExperience: { min: 0, max: 60 },
  email: { max: 254 },
  workDescription: { max: 2000 },
  linkedin: { max: 300 },
  note: { max: 2000 },
  workBlockUlbs: { max: 500 },
  othersStates: { max: 40 },
  cvBytes: 5 * 1024 * 1024,
} as const;

export const ICAI_MEMBERSHIP_NO_REGEX = /^\d{6}$/;

/** Where the person is: REGISTERED = Step 1 done (not in MoHUA's queue); SUBMITTED = Step 2 done. */
export const PRACTITIONER_STAGES = ['REGISTERED', 'SUBMITTED'] as const;
export type PractitionerStage = (typeof PRACTITIONER_STAGES)[number];

// ─── Sub-documents ─────────────────────────────────────────────────────────────

@Schema({ _id: false })
export class PractitionerConsent {
  @Prop({ type: Boolean, required: true })
  accepted!: boolean;

  /** Version of the consent wording the person agreed to, so a later wording change can be told apart. */
  @Prop({ type: String, required: true })
  version!: string;

  @Prop({ type: Date, required: true })
  at!: Date;
}
export const PractitionerConsentSchema = SchemaFactory.createForClass(PractitionerConsent);

/** One block of "Details of Work with ULBs" (Step 2). */
@Schema({ _id: false })
export class PractitionerWorkBlock {
  @Prop({ type: String, enum: WORK_BLOCK_SLOTS, required: true })
  slot!: WorkBlockSlot;

  /** One State for STATE_1/2/3; one or more for OTHERS. */
  @Prop({ type: [Types.ObjectId], ref: 'State', required: true })
  states!: Types.ObjectId[];

  /** ULBs of those States the person worked with (checked against the States on save). */
  @Prop({ type: [Types.ObjectId], ref: 'Ulb', required: true })
  ulbs!: Types.ObjectId[];

  @Prop({ type: [String], enum: PRACTITIONER_AREA_VALUES, required: true })
  areas!: PractitionerArea[];

  @Prop({ type: String, trim: true, default: null, maxlength: PRACTITIONER_LIMITS.areasOther.max })
  areasOther!: string | null;

  @Prop({ type: String, trim: true, required: true, maxlength: PRACTITIONER_LIMITS.workDescription.max })
  description!: string;
}
export const PractitionerWorkBlockSchema = SchemaFactory.createForClass(PractitionerWorkBlock);

/** An uploaded CV / firm profile (private S3 object). */
@Schema({ _id: false })
export class PractitionerFile {
  @Prop({ type: String, required: true })
  key!: string;

  @Prop({ type: String, required: true })
  name!: string;

  @Prop({ type: Number, required: true })
  size!: number;
}
export const PractitionerFileSchema = SchemaFactory.createForClass(PractitionerFile);

/**
 * The Community of Practitioners answers, embedded in the user as `users.practitionerProfile` (set only on
 * PRACTITIONER users; anyone who completes Step 1 becomes one). The account fields (name, email, mobile) and MoHUA's review
 * state stay on the user: `users.status` is NA after Step 1 (not in the review queue) and PENDING after
 * Step 2.
 */
@Schema({ _id: false, timestamps: true })
export class PractitionerProfile {
  // ── Step 1: Register ──
  @Prop({ type: String, enum: PRACTITIONER_QUALIFICATIONS, required: true })
  qualification!: PractitionerQualification;

  /** Highest educational qualification, or highest/last held designation (see QUALIFICATION_FOLLOW_UP). */
  @Prop({ type: String, trim: true, default: null, maxlength: PRACTITIONER_LIMITS.qualificationDetail.max })
  qualificationDetail!: string | null;

  /** Awarding university/institution (EDUCATION follow-up only). */
  @Prop({ type: String, trim: true, default: null, maxlength: PRACTITIONER_LIMITS.institution.max })
  institution!: string | null;

  /** Stored as a string: ICAI numbers can start with 0. */
  @Prop({ type: String, match: ICAI_MEMBERSHIP_NO_REGEX, default: null })
  icaiMembershipNo!: string | null;

  @Prop({ type: String, trim: true, maxlength: PRACTITIONER_LIMITS.firm.max, default: '' })
  firm!: string;

  @Prop({ type: Types.ObjectId, ref: 'State', required: true })
  state!: Types.ObjectId;

  /** One of the State's cities (web/cop-registration/cop-cities.service.ts). */
  @Prop({ type: String, trim: true, required: true, maxlength: PRACTITIONER_LIMITS.city.max })
  city!: string;

  @Prop({
    type: [String],
    enum: PRACTITIONER_AREA_VALUES,
    required: true,
    validate: [(v: string[]) => Array.isArray(v) && v.length > 0, 'At least one area of expertise is required.'],
  })
  expertise!: PractitionerArea[];

  @Prop({ type: String, trim: true, default: null, maxlength: PRACTITIONER_LIMITS.areasOther.max })
  expertiseOther!: string | null;

  @Prop({ type: Number, required: true, min: 0, max: PRACTITIONER_LIMITS.yearsOfExperience.max })
  yearsOfExperience!: number;

  @Prop({ type: Number, required: true, min: 0, max: PRACTITIONER_LIMITS.yearsOfExperience.max })
  ulbYearsOfExperience!: number;

  /** "Signed-in ULB, State DMA and MoHUA users can see my email and mobile number." */
  @Prop({ type: PractitionerConsentSchema, required: true })
  displayConsent!: PractitionerConsent;

  /** "You may store my information and contact me about future opportunities." */
  @Prop({ type: PractitionerConsentSchema, required: true })
  storeConsent!: PractitionerConsent;

  @Prop({ type: String, enum: PRACTITIONER_STAGES, required: true })
  stage!: PractitionerStage;

  @Prop({ type: Date, required: true })
  registeredAt!: Date;

  // ── Step 2: Complete your profile ──
  @Prop({ type: [PractitionerWorkBlockSchema], default: undefined })
  workBlocks?: PractitionerWorkBlock[];

  @Prop({ type: String, enum: [...PRACTITIONER_ENGAGEMENTS, null], default: null })
  engagement?: PractitionerEngagement | null;

  @Prop({ type: String, trim: true, default: null, maxlength: PRACTITIONER_LIMITS.linkedin.max })
  linkedin?: string | null;

  @Prop({ type: String, trim: true, default: null, maxlength: PRACTITIONER_LIMITS.note.max })
  note?: string | null;

  @Prop({ type: PractitionerFileSchema, default: null })
  cv?: PractitionerFile | null;

  @Prop({ type: Date, default: null })
  submittedAt?: Date | null;

  // ── The emailed "Complete your profile" link ──
  /**
   * Random nonce behind the current link token (`<userId>.<nonce>.<hmac>`, see cop-profile-link.util.ts).
   * Only the nonce is stored; without the server secret it cannot be turned into a working link. A new
   * nonce (resend) invalidates earlier links; it is cleared when Step 2 is submitted.
   */
  @Prop({ type: String, default: null })
  profileLinkNonce?: string | null;

  @Prop({ type: Date, default: null })
  profileLinkExpiresAt?: Date | null;

  /** When the automatic "Complete your profile" email (email 2) went out; it goes out at most once. */
  @Prop({ type: Date, default: null })
  profileLinkEmailSentAt?: Date | null;

  createdAt?: Date;
  updatedAt?: Date;
}

export const PractitionerProfileSchema = SchemaFactory.createForClass(PractitionerProfile);
