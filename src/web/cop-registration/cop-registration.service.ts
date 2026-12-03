import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcrypt';
import { randomBytes } from 'crypto';
import { Model, Types } from 'mongoose';
import { RedisService } from 'src/core/services/redis/redis.service';
import { Role } from 'src/module/auth/enum/role.enum';
import { otpVerifiedKey } from 'src/module/auth/otp/otp-redis.types';
import {
  CHARTERED_ACCOUNTANT,
  OTHER_QUALIFICATION,
  PRACTITIONER_EXPERTISE,
  PRACTITIONER_LIMITS,
  PRACTITIONER_QUALIFICATIONS,
  PractitionerProfile,
  PractitionerQualification,
  PractitionerExpertise,
} from 'src/schemas/user/practitioner-profile.schema';
import { State } from 'src/schemas/state.schema';
import { User } from 'src/schemas/user/user.schema';
import {
  COP_CONSENT_TEXT,
  COP_CONSENT_VERSION,
  COP_ERROR_CODES,
  COP_MESSAGES,
  CopContactField,
} from './cop-registration.constants';
import { CheckCopAvailabilityDto } from './dto/check-cop-availability.dto';
import { CreateCopRegistrationDto } from './dto/create-cop-registration.dto';

/** The OTP purposes that prove ownership of each contact (module/auth OtpService). */
const MOBILE_PURPOSE = 'mobile-verify';
const EMAIL_PURPOSE = 'email-verify';
const PURPOSE_BY_FIELD: Record<CopContactField, string> = { mobile: MOBILE_PURPOSE, email: EMAIL_PURPOSE };
/** How long one registration may hold its email lock; it is released as soon as the save finishes. */
const REGISTER_LOCK_MS = 30_000;

/** Matches `value` exactly but ignoring case (older user records may store mixed-case emails). */
const exactIgnoreCase = (value: string) => new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');

@Injectable()
export class CopRegistrationService {
  private readonly logger = new Logger(CopRegistrationService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(State.name) private readonly stateModel: Model<State>,
    private readonly redisService: RedisService,
  ) {}

  /** Everything the public form needs to render: option lists, the State list (with UTs), limits and consent text. */
  async getOptions() {
    const states = await this.stateModel
      .find({ isActive: { $ne: false } })
      .select('_id name code isUT')
      .sort({ name: 1 })
      .lean()
      .exec();

    return {
      qualifications: PRACTITIONER_QUALIFICATIONS,
      expertise: PRACTITIONER_EXPERTISE,
      states,
      limits: PRACTITIONER_LIMITS,
      consent: { version: COP_CONSENT_VERSION, text: COP_CONSENT_TEXT },
    };
  }

  /**
   * Answers only for contacts the caller has just verified (each with its OTP verificationToken), so it
   * cannot be used to probe whether other people's email addresses or numbers have an account. Does not
   * use up the verification.
   */
  async checkAvailability(dto: CheckCopAvailabilityDto) {
    if (!dto.mobile && !dto.email) throw new BadRequestException('Send a mobile number or an email address.');

    const unverified = await this.unverifiedContacts([
      ...(dto.mobile ? [{ field: 'mobile' as const, contact: dto.mobile, token: dto.mobileVerificationToken }] : []),
      ...(dto.email ? [{ field: 'email' as const, contact: dto.email, token: dto.emailVerificationToken }] : []),
    ]);
    if (unverified.length) throw this.notVerified(unverified);

    const taken = await this.findTakenContacts(dto.mobile, dto.email);
    return {
      ...(dto.mobile ? { mobile: { available: !taken.includes('mobile') } } : {}),
      ...(dto.email ? { email: { available: !taken.includes('email') } } : {}),
    };
  }

  /**
   * Saves one PRACTITIONER user (status PENDING) with the form answers in `practitionerProfile`.
   * Both contacts must have passed their OTP, proven by the verificationTokens it returned, and belong to
   * no other user. The two passes are claimed (used up) atomically before saving, so concurrent requests
   * cannot both use the same verified contact.
   */
  async register(dto: CreateCopRegistrationDto): Promise<{ message: string; status: 'PENDING'; email: string }> {
    const { mobile, email } = dto;

    // The person must have agreed to the current consent wording, so the saved version is the one they saw.
    if (dto.consentVersion !== COP_CONSENT_VERSION) {
      throw new BadRequestException({
        message: COP_MESSAGES.consentChanged,
        code: COP_ERROR_CODES.CONSENT_CHANGED,
        data: { fields: ['consent'] },
      });
    }

    // Cheap check first, so a wrong State does not use up the OTP passes.
    const stateExists = await this.stateModel.exists({ _id: dto.stateId, isActive: { $ne: false } });
    if (!stateExists) {
      throw new BadRequestException({
        message: COP_MESSAGES.invalidState,
        code: COP_ERROR_CODES.INVALID_STATE,
        data: { fields: ['stateId'] },
      });
    }

    const tokens = [
      { field: 'mobile' as const, contact: mobile, token: dto.mobileVerificationToken },
      { field: 'email' as const, contact: email, token: dto.emailVerificationToken },
    ];

    // 1. Proof first (read-only), so this endpoint never tells a caller without both OTP passes whether a
    //    contact is registered: a wrong token always gets 400, whatever the contact.
    const unverified = await this.unverifiedContacts(tokens);
    if (unverified.length) throw this.notVerified(unverified);

    // 2. One registration per email at a time, from the availability check to the save, so two concurrent
    //    submits can never both save the same email — whether or not the practitioner_email_unique index
    //    could be built (users.email has no other unique index).
    const lockKey = `cop:register-lock:${email}`;
    const lockToken = await this.redisService.acquireLock(lockKey, REGISTER_LOCK_MS);
    if (!lockToken) {
      throw new ConflictException({
        message: COP_MESSAGES.registrationInProgress,
        code: COP_ERROR_CODES.REGISTRATION_IN_PROGRESS,
        data: { fields: ['email'] },
      });
    }
    try {
      await this.saveRegistration(dto, tokens);
    } finally {
      await this.redisService.releaseLock(lockKey, lockToken).catch((err: unknown) => {
        this.logger.warn(`Could not release ${lockKey} (it expires on its own): ${String(err)}`);
      });
    }

    return { message: COP_MESSAGES.received, status: 'PENDING', email };
  }

  /** Steps 3 to 5 of register(), run while holding the per-email lock. */
  private async saveRegistration(
    dto: CreateCopRegistrationDto,
    tokens: { field: CopContactField; contact: string; token: string }[],
  ): Promise<void> {
    const { mobile, email } = dto;

    // 3. Report a taken contact before using up any pass, so the free one stays verified.
    await this.assertContactsAvailable(mobile, email);

    // 4. Use up both passes atomically.
    const passes = tokens.map((t) => ({
      field: t.field,
      key: otpVerifiedKey(PURPOSE_BY_FIELD[t.field], t.contact),
      token: t.token,
    }));
    const ttlsMs = await this.redisService.claimAll(
      passes.map((p) => p.key),
      passes.map((p) => p.token),
    );
    // Both matched a moment ago, so another request used them in between.
    if (!ttlsMs) throw this.notVerified(['mobile', 'email']);

    // When each pass would have expired (null: no expiry), so a restore never extends it.
    const claimedAt = Date.now();
    const expiresAt = ttlsMs.map((ttl) => (ttl === -1 ? null : claimedAt + ttl));
    // Puts passes back only if nothing newer was written since, for the time they still have left. Best
    // effort: a failure here is logged and never replaces the error the caller is about to get.
    const restorePasses = async (fields: CopContactField[]) => {
      try {
        await Promise.all(
          passes.flatMap((p, i) => {
            if (!fields.includes(p.field)) return [];
            const exp = expiresAt[i];
            // -1 means "no expiry" to restoreIfAbsent, so use it only for a pass that never expired; an
            // expiring pass whose time has run out is not restored at all.
            if (exp === null) return [this.redisService.restoreIfAbsent(p.key, p.token, -1)];
            const remainingMs = exp - Date.now();
            return remainingMs > 0 ? [this.redisService.restoreIfAbsent(p.key, p.token, remainingMs)] : [];
          }),
        );
      } catch (err) {
        this.logger.warn(`Could not give back OTP passes for ${fields.join(', ')}: ${String(err)}`);
      }
    };

    // 5. Save. users.password is required, but a practitioner does not sign in yet: store a hash of a random secret
    // nobody knows. The login ticket decides how a practitioner gets a real password.
    const unusablePassword = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
    const qualification = dto.qualification as PractitionerQualification;

    const practitionerProfile: PractitionerProfile = {
      qualification,
      qualificationOther: qualification === OTHER_QUALIFICATION ? (dto.qualificationOther ?? null) : null,
      icaiMembershipNo: qualification === CHARTERED_ACCOUNTANT ? (dto.icaiMembershipNo ?? null) : null,
      firm: dto.firm ?? '',
      state: new Types.ObjectId(dto.stateId),
      city: dto.city,
      expertise: dto.expertise as PractitionerExpertise[],
      yearsOfExperience: dto.yearsOfExperience,
      ulbsWorkedWith: dto.ulbsWorkedWith,
      workDescription: dto.workDescription,
      // Checked in register() to equal COP_CONSENT_VERSION: the version of the wording the person agreed to.
      consent: { accepted: true, version: dto.consentVersion, at: new Date() },
    };

    try {
      await this.userModel.create({
        name: dto.name,
        email,
        mobile,
        password: unusablePassword,
        role: Role.PRACTITIONER,
        status: 'PENDING',
        isEmailVerified: true,
        isXVIFCProfileVerified: false,
        practitionerProfile,
      });
    } catch (err) {
      const dup = err as { code?: number; keyPattern?: Record<string, unknown> };
      if (dup.code === 11000) {
        // Lost a race for this mobile (users.mobile is unique) or email (unique among practitioners).
        // Only the clashing contact is gone; give the other its pass back.
        const field: CopContactField = dup.keyPattern && 'email' in dup.keyPattern ? 'email' : 'mobile';
        await restorePasses(field === 'email' ? ['mobile'] : ['email']);
        throw this.contactTaken([field]);
      }
      // Anything else (e.g. the database is down) is not the person's fault: give the passes back so
      // they can submit again without verifying again.
      this.logger.error(`CoP registration save failed: ${String(err)}`);
      await restorePasses(['mobile', 'email']);
      throw err;
    }
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  /** The contacts whose current OTP pass does not hold the given verification token. Read-only. */
  private async unverifiedContacts(
    items: { field: CopContactField; contact: string; token?: string }[],
  ): Promise<CopContactField[]> {
    const results = await Promise.all(
      items.map(async ({ field, contact, token }) =>
        token && (await this.redisService.valueEquals(otpVerifiedKey(PURPOSE_BY_FIELD[field], contact), token))
          ? null
          : field,
      ),
    );
    return results.filter((f): f is CopContactField => f !== null);
  }

  private notVerified(fields: CopContactField[]): BadRequestException {
    return new BadRequestException({
      message: fields.includes('mobile') ? COP_MESSAGES.mobileNotVerified : COP_MESSAGES.emailNotVerified,
      code: COP_ERROR_CODES.CONTACT_NOT_VERIFIED,
      data: { fields },
    });
  }

  private async assertContactsAvailable(mobile: string, email: string): Promise<void> {
    const taken = await this.findTakenContacts(mobile, email);
    if (taken.length) throw this.contactTaken(taken);
  }

  /**
   * A mobile number is taken if ANY user holds it in `mobile`, deleted or not (users.mobile has a unique
   * index and a soft delete keeps the number), or if a user who is not deleted has it in any other field
   * OTP login matches a number against (UsersRepository.resolveByIdentifier): census/SB code or a contact
   * number. Otherwise the new practitioner would take over that account's mobile OTP login. An email is
   * taken, ignoring case (older records may store mixed case), by a user who is not deleted, since login
   * resolves a shared email to one user, or by a soft-deleted user's `originalEmail` (a delete scrambles
   * `email` and keeps the real one there, which a reactivation restores).
   */
  private async findTakenContacts(mobile?: string, email?: string): Promise<CopContactField[]> {
    const [mobileTaken, emailTaken] = await Promise.all([
      mobile
        ? this.userModel.exists({
            $or: [
              { mobile },
              {
                isDeleted: { $ne: true },
                $or: [
                  { censusCode: mobile },
                  { sbCode: mobile },
                  { accountantConatactNumber: mobile },
                  { commissionerConatactNumber: mobile },
                  { departmentContactNumber: mobile },
                ],
              },
            ],
          })
        : null,
      email
        ? this.userModel.exists({
            $or: [
              { email: exactIgnoreCase(email), isDeleted: { $ne: true } },
              { originalEmail: exactIgnoreCase(email), isDeleted: true },
            ],
          })
        : null,
    ]);
    const taken: CopContactField[] = [];
    if (mobileTaken) taken.push('mobile');
    if (emailTaken) taken.push('email');
    return taken;
  }

  private contactTaken(fields: CopContactField[]): ConflictException {
    return new ConflictException({
      message: fields.includes('mobile') ? COP_MESSAGES.mobileTaken : COP_MESSAGES.emailTaken,
      code: COP_ERROR_CODES.CONTACT_TAKEN,
      data: { fields },
    });
  }
}
