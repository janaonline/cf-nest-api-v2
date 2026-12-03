import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';

/** Qualifications offered on the CoP registration form. The ICAI number is required only for CHARTERED_ACCOUNTANT. */
export const PRACTITIONER_QUALIFICATIONS = [
  'Chartered Accountant',
  'Cost Accountant',
  'Consultant',
  'Academic or researcher',
  'Other',
] as const;
export type PractitionerQualification = (typeof PRACTITIONER_QUALIFICATIONS)[number];
export const CHARTERED_ACCOUNTANT: PractitionerQualification = 'Chartered Accountant';
export const OTHER_QUALIFICATION: PractitionerQualification = 'Other';

export const PRACTITIONER_EXPERTISE = [
  'Municipal accounts',
  'Audit',
  'Property tax',
  'Own source revenue',
  'Budgeting',
  'PFMS',
  'GIS mapping',
  'User charges',
] as const;
export type PractitionerExpertise = (typeof PRACTITIONER_EXPERTISE)[number];

/** Field limits, shared by the DTO and this schema so the two cannot drift. */
export const PRACTITIONER_LIMITS = {
  name: { min: 3, max: 100 },
  qualificationOther: { min: 2, max: 100 },
  firm: { max: 200 },
  city: { min: 2, max: 100 },
  ulbsWorkedWith: { min: 3, max: 500 },
  workDescription: { min: 50, max: 2000 },
  yearsOfExperience: { min: 0, max: 60 },
  email: { max: 254 },
} as const;

export const ICAI_MEMBERSHIP_NO_REGEX = /^\d{6}$/;

@Schema({ _id: false })
export class PractitionerConsent {
  @Prop({ type: Boolean, required: true })
  accepted!: boolean;

  /** Version of the consent text the person agreed to, so a later wording change can be told apart. */
  @Prop({ type: String, required: true })
  version!: string;

  @Prop({ type: Date, required: true })
  at!: Date;
}
const PractitionerConsentSchema = SchemaFactory.createForClass(PractitionerConsent);

/**
 * The Community of Practitioners form answers, embedded in the user as `users.practitionerProfile` (set only
 * on PRACTITIONER users). The account fields (name, email, mobile) and MoHUA's review state (`users.status`)
 * stay on the user itself — this sub-document has no status of its own.
 */
@Schema({ _id: false, timestamps: true })
export class PractitionerProfile {
  @Prop({ type: String, enum: PRACTITIONER_QUALIFICATIONS, required: true })
  qualification!: PractitionerQualification;

  @Prop({ type: String, trim: true, maxlength: PRACTITIONER_LIMITS.qualificationOther.max, default: null })
  qualificationOther!: string | null;

  /** Stored as a string: ICAI numbers can start with 0. */
  @Prop({ type: String, match: ICAI_MEMBERSHIP_NO_REGEX, default: null })
  icaiMembershipNo!: string | null;

  @Prop({ type: String, trim: true, maxlength: PRACTITIONER_LIMITS.firm.max, default: '' })
  firm!: string;

  @Prop({ type: Types.ObjectId, ref: 'State', required: true })
  state!: Types.ObjectId;

  @Prop({ type: String, trim: true, required: true, maxlength: PRACTITIONER_LIMITS.city.max })
  city!: string;

  @Prop({
    type: [String],
    enum: PRACTITIONER_EXPERTISE,
    required: true,
    validate: [(v: string[]) => Array.isArray(v) && v.length > 0, 'At least one area of expertise is required.'],
  })
  expertise!: PractitionerExpertise[];

  @Prop({
    type: Number,
    required: true,
    min: PRACTITIONER_LIMITS.yearsOfExperience.min,
    max: PRACTITIONER_LIMITS.yearsOfExperience.max,
  })
  yearsOfExperience!: number;

  @Prop({ type: String, trim: true, required: true, maxlength: PRACTITIONER_LIMITS.ulbsWorkedWith.max })
  ulbsWorkedWith!: string;

  @Prop({ type: String, trim: true, required: true, maxlength: PRACTITIONER_LIMITS.workDescription.max })
  workDescription!: string;

  @Prop({ type: PractitionerConsentSchema, required: true })
  consent!: PractitionerConsent;

  createdAt?: Date;
  updatedAt?: Date;
}

export const PractitionerProfileSchema = SchemaFactory.createForClass(PractitionerProfile);
