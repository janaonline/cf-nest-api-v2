/* eslint-disable prettier/prettier */
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, HydratedDocument, Types } from 'mongoose';
import { Role } from '../../module/auth/enum/role.enum';
import { Permission } from '../../module/auth/enum/roles-xvi-fc.enum';
import { PractitionerProfile, PractitionerProfileSchema } from './practitioner-profile.schema';

export type UserDocument = HydratedDocument<User>;
export type SafeUser = Omit<User, 'password' | 'refreshTokenHash' | 'otpHash'>;

@Schema({
  timestamps: true,
  toJSON: {
    transform: (_doc, ret: Record<string, unknown>) => {
      delete ret['password'];
      delete ret['refreshTokenHash'];
      delete ret['otpHash'];
      // Half of a CoP "Complete your profile" link; never sent back in a response.
      const profile = ret['practitionerProfile'] as Record<string, unknown> | undefined;
      if (profile) delete profile['profileLinkNonce'];
      return ret;
    },
  },
})
export class User extends Document {
  @Prop({ required: true })
  name!: string;

  @Prop({ type: String, default: null, unique: true })
  mobile!: string;

  @Prop({ type: String, default: '' })
  email!: string;

  @Prop({ required: true, select: false })
  password!: string;

  @Prop({ type: Number, required: true, default: 0, select: false })
  loginAttempts!: number;

  @Prop({ type: Number, select: false })
  lockUntil!: number;

  @Prop({ type: Boolean, default: false, select: false })
  isLocked!: boolean;

  @Prop({ type: String, enum: Object.values(Role), required: true })
  role!: Role;

  @Prop({ type: String, required: false })
  username!: string;

  @Prop({ type: String, default: null })
  sbCode!: string;

  @Prop({ type: String, default: null })
  censusCode!: string;

  @Prop({ type: String, default: '' })
  designation!: string;

  @Prop({ type: String, default: '' })
  organization!: string;

  @Prop({ type: Types.ObjectId, ref: 'State' })
  state!: Types.ObjectId;

  @Prop({ type: String, default: '' })
  departmentName!: string;

  @Prop({ type: String, default: '' })
  departmentContactNumber!: string;

  @Prop({ type: String, default: '' })
  departmentEmail!: string;

  @Prop({ type: String, default: '' })
  address!: string;

  @Prop({ type: Types.ObjectId, ref: 'Ulb', index: true })
  ulb!: Types.ObjectId;

  @Prop({ type: String, default: '' })
  commissionerName!: string;

  @Prop({ type: String, default: '' })
  commissionerEmail!: string;

  @Prop({ type: String, default: '' })
  commissionerConatactNumber!: string;

  @Prop({ type: String, default: '' })
  accountantName!: string;

  @Prop({ type: String, default: '' })
  accountantEmail!: string;

  @Prop({ type: String, default: '' })
  accountantConatactNumber!: string;

  // Set once this user has confirmed an email via OTP on the XVI-FC profile-verification page —
  // the STATE/MoHUA user's own email, or the ULB Nodal Officer's email. Only ever written from
  // that page's OTP-verify flow (updateProfileContacts / AuthService.setNewPassword), never
  // elsewhere.
  @Prop({ type: Boolean, default: false })
  isXviFcEmailVerified!: boolean;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  createdBy!: Types.ObjectId;

  @Prop({ type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'NA'], default: 'NA' })
  status!: string;

  @Prop({ type: String, default: '' })
  rejectReason!: string;

  @Prop({ type: Boolean, default: true })
  isActive!: boolean;

  @Prop({ type: Boolean, default: true })
  isEmailVerified!: boolean;

  @Prop({ type: Boolean, default: false, select: false })
  isPasswordResetInProgress!: boolean;

  @Prop({ type: Boolean, default: false })
  isDeleted!: boolean;

  @Prop({ type: Number, select: false })
  passwordExpires!: number;

  @Prop({ type: Array, default: [], select: false })
  passwordHistory!: string[];

  @Prop({ type: Boolean, default: false })
  isRegistered!: boolean;

  @Prop({ type: Boolean, default: false })
  isVerified2223!: boolean;

  @Prop({ type: Boolean, default: false })
  isNodalOfficer!: boolean;

  @Prop({ type: Number })
  otpAttempts!: number;

  @Prop({ type: Date })
  otpBlockedUntil!: Date;

  @Prop({ type: String, default: null, select: false })
  refreshTokenHash!: string | null;

  @Prop({ type: String, default: null, select: false })
  otpHash!: string | null;

  @Prop({ type: Date, default: null })
  otpExpiresAt!: Date | null;

  @Prop({ type: Date, default: null })
  lastLoginAt!: Date | null;

  @Prop({ type: Boolean, default: false })
  isXVIFCProfileVerified!: boolean;

  @Prop({ type: Boolean, default: false })
  isXviFcdeleted!: boolean;

  // Stores the original email when a user is soft-deleted (email is scrambled at delete time).
  // Used to detect previously registered emails on invite and to restore the original email on reactivation.
  @Prop({ type: String, default: null, index: true, sparse: true })
  originalEmail!: string | null;

  // ── NEW: XVI-FC sub-role — assigned automatically when a state user verifies their profile via OTP
  // admin   → user with isNodalOfficer: true in that state
  // reviewer → all other state users in that state
  @Prop({ type: String, enum: ['admin', 'reviewer', 'viewer'], default: null, index: true })
  xviFcSubrole!: 'admin' | 'reviewer' | 'viewer' | null;
  // ── END NEW test

  // ADC (Autonomous District Council) membership. null = a normal State user; set = an ADC user, who is
  // still role STATE but is scoped to the ULBs owned by this ADC (see isAdcUser in roles-xvi-fc.helper.ts).
  @Prop({ type: Types.ObjectId, ref: 'Adc', default: null, index: true })
  adc!: Types.ObjectId | null;

  @Prop({ type: Boolean, default: false })
  isNewUser!: boolean;

  /**
   * Per-user permission overrides.
   * Default permissions come from ROLE_PERMISSIONS in permissions.map.ts.
   * Only store deviations here — keep this empty for the vast majority of users.
   */
  @Prop({
    type: {
      allow: { type: [String], enum: Object.values(Permission), default: [] },
      deny: { type: [String], enum: Object.values(Permission), default: [] },
    },
    default: () => ({ allow: [], deny: [] }),
  })
  permissionOverrides!: {
    allow: Permission[];
    deny: Permission[];
  };

  /**
   * Community of Practitioners form answers (web/cop-registration). Set only on role PRACTITIONER; absent
   * (undefined, not an empty object) on every other user.
   */
  @Prop({ type: PractitionerProfileSchema, default: undefined })
  practitionerProfile?: PractitionerProfile;

  // Managed by `timestamps: true` above — declared here only so TS knows they exist.
  createdAt?: Date;
  updatedAt?: Date;
}

export const UserSchema = SchemaFactory.createForClass(User);

// One admin per ADC, enforced by the DB so two concurrent invites can't both create one (users.service maps
// the E11000 to ADC_ADMIN_EXISTS). Partial: only active ADC admins are indexed, so no other user is affected,
// and every removal path sets isDeleted: true. The key includes xviFcSubrole so it never clashes with the
// plain `adc` index above.
UserSchema.index(
  { adc: 1, xviFcSubrole: 1 },
  {
    name: 'uniq_active_adc_admin',
    unique: true,
    partialFilterExpression: { adc: { $type: 'objectId' }, xviFcSubrole: 'admin', isDeleted: false },
  },
);

// No two practitioners (not deleted) may share an email, so concurrent CoP registrations cannot both save
// one (web/cop-registration). Partial on purpose: other roles already share emails in existing data.
UserSchema.index(
  { email: 1 },
  {
    unique: true,
    partialFilterExpression: { role: Role.PRACTITIONER, isDeleted: false },
    name: 'practitioner_email_unique',
  },
);

// The CoP one-hour job (web/cop-registration) looks for practitioners still at Step 1 whose
// "Complete your profile" email has not gone out. Partial: only practitioner docs are indexed.
UserSchema.index(
  { 'practitionerProfile.stage': 1, 'practitionerProfile.registeredAt': 1 },
  { partialFilterExpression: { role: Role.PRACTITIONER }, name: 'practitioner_stage_registered' },
);
