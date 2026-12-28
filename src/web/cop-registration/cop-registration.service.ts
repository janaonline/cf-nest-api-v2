import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcrypt';
import { plainToInstance } from 'class-transformer';
import { ValidationError, validate } from 'class-validator';
import { randomBytes, randomUUID } from 'crypto';
import { Model, Types } from 'mongoose';
import { S3Service } from 'src/core/s3/s3.service';
import { RedisService } from 'src/core/services/redis/redis.service';
import { Role } from 'src/module/auth/enum/role.enum';
import { otpVerifiedKey } from 'src/module/auth/otp/otp-redis.types';
import { State } from 'src/schemas/state.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import {
  CHARTERED_ACCOUNTANT,
  OTHER_AREA,
  PRACTITIONER_AREAS,
  PRACTITIONER_ENGAGEMENTS,
  PRACTITIONER_LIMITS,
  PRACTITIONER_QUALIFICATIONS,
  PractitionerArea,
  PractitionerConsent,
  PractitionerEngagement,
  PractitionerFile,
  PractitionerQualification,
  PractitionerWorkBlock,
  QUALIFICATION_FOLLOW_UP,
  WORK_BLOCK_SLOTS,
  WorkBlockSlot,
} from 'src/schemas/user/practitioner-profile.schema';
import { User } from 'src/schemas/user/user.schema';
import { CopCitiesService } from './cop-cities.service';
import { CopEmailsService } from './cop-emails.service';
import { buildProfileLinkToken, newProfileLinkNonce, parseProfileLinkToken } from './cop-profile-link.util';
import {
  COP_CONSENT_VERSION,
  COP_DISPLAY_CONSENT_TEXT,
  COP_ERROR_CODES,
  COP_MESSAGES,
  COP_PROFILE_LINK_DELAY_MS,
  COP_PROFILE_LINK_TTL_DAYS,
  COP_REPLY_DAYS,
  COP_RESEND_COOLDOWN_SECONDS,
  COP_STORE_CONSENT_TEXT,
  CopContactField,
} from './cop-registration.constants';
import { CheckCopAvailabilityDto } from './dto/check-cop-availability.dto';
import { CompleteProfileDto, WorkBlockDto } from './dto/complete-profile.dto';
import { RegisterCopDto } from './dto/register-cop.dto';
import { ResendProfileLinkDto } from './dto/resend-profile-link.dto';

/** The OTP purposes that prove ownership of each contact (module/auth OtpService). */
const MOBILE_PURPOSE = 'mobile-verify';
const EMAIL_PURPOSE = 'email-verify';
const PURPOSE_BY_FIELD: Record<CopContactField, string> = { mobile: MOBILE_PURPOSE, email: EMAIL_PURPOSE };
/** How long one registration may hold its email lock; it is released as soon as the save finishes. */
const REGISTER_LOCK_MS = 30_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** At most this many overdue "Complete your profile" emails per run of the job. */
const OVERDUE_BATCH = 200;

/** Matches `value` exactly but ignoring case (older user records may store mixed-case emails). */
const exactIgnoreCase = (value: string) => new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');

type ContactToken = { field: CopContactField; contact: string; token: string };

/** The uploaded CV, as multer (memory storage) hands it over. */
export interface UploadedCv {
  buffer: Buffer;
  size: number;
  originalname: string;
}

/** Step 1 saved: the practitioner, and the token that opens Step 2 now. */
export type RegisterResult = { email: string; name: string; profileToken: string };

/** Who is completing Step 2: enough to greet them and check their link. */
type LinkHolder = {
  _id: Types.ObjectId;
  name: string;
  email: string;
  practitionerProfile?: { profileLinkExpiresAt?: Date | null };
};

/**
 * Community of Practitioners registration (TS-1625), two steps:
 * - Step 1 (`register`): every valid registration (0 years of experience too) becomes a PRACTITIONER user at
 *   stage REGISTERED (status NA: not in MoHUA's queue), and gets a "Complete your profile" link token.
 * - Step 2 (`completeProfile`): work with ULBs etc.; stage SUBMITTED, status PENDING (MoHUA's queue), email 3.
 * - Email 2 (the link) goes out once: on "Do this later", or by the job when Step 2 is not in an hour later.
 */
@Injectable()
export class CopRegistrationService {
  private readonly logger = new Logger(CopRegistrationService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(State.name) private readonly stateModel: Model<State>,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<Ulb>,
    private readonly redisService: RedisService,
    private readonly config: ConfigService,
    private readonly s3: S3Service,
    private readonly cities: CopCitiesService,
    private readonly emails: CopEmailsService,
  ) {}

  // ─── Reference data ─────────────────────────────────────────────────────────

  /** Everything the public form needs: option lists, States (UTs included, flagged), limits, consent text. */
  async getOptions() {
    const states = await this.stateModel
      .find({ isActive: { $ne: false } })
      .select('_id name code isUT')
      .sort({ name: 1 })
      .lean()
      .exec();

    return {
      qualifications: PRACTITIONER_QUALIFICATIONS,
      qualificationFollowUps: QUALIFICATION_FOLLOW_UP,
      areas: PRACTITIONER_AREAS,
      otherArea: OTHER_AREA,
      engagements: PRACTITIONER_ENGAGEMENTS,
      states,
      replyDays: COP_REPLY_DAYS,
      limits: PRACTITIONER_LIMITS,
      consent: {
        version: COP_CONSENT_VERSION,
        displayText: COP_DISPLAY_CONSENT_TEXT,
        storeText: COP_STORE_CONSENT_TEXT,
      },
    };
  }

  citiesOf(stateId: string): Promise<string[]> {
    return this.cities.citiesOf(stateId);
  }

  /** ULBs of the given States, for Step 2's "Name of ULB(s)" lists. */
  async ulbsOf(stateIds: string[]) {
    if (!stateIds.length) return [];
    return this.ulbModel
      .find({ state: { $in: stateIds.map((id) => new Types.ObjectId(id)) }, isActive: { $ne: false } })
      .select('_id name state')
      .sort({ name: 1 })
      .lean()
      .exec();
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

  // ─── Step 1: Register ───────────────────────────────────────────────────────

  async register(dto: RegisterCopDto): Promise<RegisterResult> {
    const { mobile, email } = dto;

    // The person must have agreed to the current consent wording, so the saved version is the one they saw.
    if (dto.consentVersion !== COP_CONSENT_VERSION) {
      throw new BadRequestException({
        message: COP_MESSAGES.consentChanged,
        code: COP_ERROR_CODES.CONSENT_CHANGED,
        data: { fields: ['displayConsent', 'storeConsent'] },
      });
    }

    // Cheap checks first, so a wrong answer does not use up the OTP passes.
    const stateExists = await this.stateModel.exists({ _id: dto.stateId, isActive: { $ne: false } });
    if (!stateExists) {
      throw new BadRequestException({
        message: COP_MESSAGES.invalidState,
        code: COP_ERROR_CODES.INVALID_STATE,
        data: { fields: ['stateId'] },
      });
    }
    if (!(await this.cities.isCityOf(dto.stateId, dto.city))) {
      throw new BadRequestException({
        message: COP_MESSAGES.invalidCity,
        code: COP_ERROR_CODES.INVALID_CITY,
        data: { fields: ['city'] },
      });
    }
    if (dto.ulbYearsOfExperience > dto.yearsOfExperience) {
      throw this.invalidFields({ ulbYearsOfExperience: 'This cannot be more than your total years of experience.' });
    }

    const tokens: ContactToken[] = [
      { field: 'mobile', contact: mobile, token: dto.mobileVerificationToken },
      { field: 'email', contact: email, token: dto.emailVerificationToken },
    ];
    // Proof first (read-only), so this endpoint never tells a caller without both OTP passes whether a
    // contact is registered: a wrong token always gets 400, whatever the contact.
    const unverified = await this.unverifiedContacts(tokens);
    if (unverified.length) throw this.notVerified(unverified);

    // One registration per email at a time, from the duplicate check to the save; the
    // practitioner_email_unique index covers saves slower than the lock.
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
      return await this.createPractitioner(dto, tokens);
    } finally {
      await this.redisService.releaseLock(lockKey, lockToken).catch((err: unknown) => {
        this.logger.warn(`Could not release ${lockKey} (it expires on its own): ${String(err)}`);
      });
    }
  }

  /** A PRACTITIONER user at stage REGISTERED (not in MoHUA's queue) and a link token. */
  private async createPractitioner(dto: RegisterCopDto, tokens: ContactToken[]): Promise<RegisterResult> {
    const { mobile, email } = dto;

    // Someone who did Step 1 before (same mobile AND email) and not Step 2 gets the link again instead of a
    // second registration. If only one contact matches, the taken-contact check below names it, since
    // "Email me the link again" needs both to match.
    const incomplete = await this.userModel.exists({
      role: Role.PRACTITIONER,
      isDeleted: { $ne: true },
      'practitionerProfile.stage': 'REGISTERED',
      mobile,
      email: exactIgnoreCase(email),
    });
    if (incomplete) {
      throw new ConflictException({
        message: COP_MESSAGES.profileIncomplete,
        code: COP_ERROR_CODES.PROFILE_INCOMPLETE,
        data: { fields: ['mobile', 'email'] },
      });
    }

    // Report a taken contact before using up any pass, so the free one stays verified.
    await this.assertContactsAvailable(mobile, email);
    const passes = await this.claimPasses(tokens);

    const now = new Date();
    const userId = new Types.ObjectId();
    const nonce = newProfileLinkNonce();
    // users.password is required, but a practitioner does not sign in yet: store a hash of a random secret
    // nobody knows. The login ticket decides how a practitioner gets a real password.
    const unusablePassword = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
    // name and email live on the user itself, not in practitionerProfile.
    const profileAnswers = this.step1Answers(dto, now);

    try {
      await this.userModel.create({
        _id: userId,
        name: dto.name,
        email,
        mobile,
        password: unusablePassword,
        role: Role.PRACTITIONER,
        // NA, not PENDING: MoHUA reviews only once Step 2 is submitted.
        status: 'NA',
        isEmailVerified: true,
        isXVIFCProfileVerified: false,
        practitionerProfile: {
          ...profileAnswers,
          stage: 'REGISTERED',
          registeredAt: now,
          profileLinkNonce: nonce,
          profileLinkExpiresAt: new Date(now.getTime() + COP_PROFILE_LINK_TTL_DAYS * DAY_MS),
          profileLinkEmailSentAt: null,
        },
      });
    } catch (err) {
      const dup = err as { code?: number; keyPattern?: Record<string, unknown> };
      if (dup.code === 11000) {
        // Lost a race for this mobile (users.mobile is unique) or email (unique among practitioners).
        // Only the clashing contact is gone; give the other its pass back.
        const field: CopContactField = dup.keyPattern && 'email' in dup.keyPattern ? 'email' : 'mobile';
        await passes.restore(field === 'email' ? ['mobile'] : ['email']);
        throw this.contactTaken([field]);
      }
      this.logger.error(`CoP registration save failed: ${String(err)}`);
      await passes.restore(['mobile', 'email']);
      throw err;
    }

    return {
      email,
      name: dto.name,
      profileToken: buildProfileLinkToken(this.linkSecret(), userId.toHexString(), nonce),
    };
  }

  /** The Step 1 answers saved in `practitionerProfile` (name, email and mobile live on the user itself). */
  private step1Answers(dto: RegisterCopDto, now: Date) {
    const qualification = dto.qualification as PractitionerQualification;
    const followUp = QUALIFICATION_FOLLOW_UP[qualification];
    const expertise = dto.expertise as PractitionerArea[];
    const consent = (): PractitionerConsent => ({ accepted: true, version: dto.consentVersion, at: now });
    return {
      qualification,
      qualificationDetail: followUp ? (dto.qualificationDetail ?? null) : null,
      institution: followUp === 'EDUCATION' ? (dto.institution ?? null) : null,
      icaiMembershipNo: qualification === CHARTERED_ACCOUNTANT ? (dto.icaiMembershipNo ?? null) : null,
      firm: dto.firm ?? '',
      state: new Types.ObjectId(dto.stateId),
      city: dto.city,
      expertise,
      expertiseOther: expertise.includes(OTHER_AREA) ? (dto.expertiseOther ?? null) : null,
      yearsOfExperience: dto.yearsOfExperience,
      ulbYearsOfExperience: dto.ulbYearsOfExperience,
      displayConsent: consent(),
      storeConsent: consent(),
    };
  }

  // ─── The "Complete your profile" link ───────────────────────────────────────

  /** Who the link belongs to, to greet them on Step 2. */
  async getProfileByToken(token: string): Promise<{ name: string; email: string }> {
    const holder = await this.findLinkHolder(token);
    return { name: holder.name, email: holder.email };
  }

  /** "Do this later": emails the link now (once; a second click just says it was sent). 503 if it could not be queued. */
  async sendLinkLater(token: string): Promise<{ email: string }> {
    const holder = await this.findLinkHolder(token);
    if ((await this.sendProfileLinkOnce(holder._id)) === 'FAILED') {
      throw new ServiceUnavailableException('We could not send the email. Please try again.');
    }
    return { email: holder.email };
  }

  /**
   * Email 2, at most once per person: the send is claimed atomically (profileLinkEmailSentAt null → now), so
   * "Do this later" and the one-hour job never both send it. If it cannot be queued the claim is undone,
   * so the job tries again. Returns SENT, NOT_DUE (already sent, or the link is no longer open) or FAILED.
   */
  async sendProfileLinkOnce(userId: Types.ObjectId): Promise<'SENT' | 'NOT_DUE' | 'FAILED'> {
    const now = new Date();
    const claimed = await this.userModel
      .findOneAndUpdate(
        {
          _id: userId,
          role: Role.PRACTITIONER,
          'practitionerProfile.stage': 'REGISTERED',
          'practitionerProfile.profileLinkEmailSentAt': null,
          'practitionerProfile.profileLinkExpiresAt': { $gt: now },
        },
        { $set: { 'practitionerProfile.profileLinkEmailSentAt': now } },
        { new: true },
      )
      .select('name email practitionerProfile.profileLinkNonce')
      .lean()
      .exec();
    const nonce = claimed?.practitionerProfile?.profileLinkNonce;
    if (!claimed || !nonce) return 'NOT_DUE';

    try {
      const token = buildProfileLinkToken(this.linkSecret(), userId.toHexString(), nonce);
      await this.emails.sendCompleteProfile(claimed.email, claimed.name, token);
      return 'SENT';
    } catch (err) {
      this.logger.error(`CoP email 2 could not be queued for ${userId.toHexString()}: ${String(err)}`);
      // A failed undo is logged, not thrown, so the job goes on with the rest of its batch.
      await this.userModel
        .updateOne(
          { _id: userId, 'practitionerProfile.profileLinkEmailSentAt': now },
          { $set: { 'practitionerProfile.profileLinkEmailSentAt': null } },
        )
        .exec()
        .catch((undoErr: unknown) =>
          this.logger.error(`CoP email 2 claim could not be undone for ${userId.toHexString()}: ${String(undoErr)}`),
        );
      return 'FAILED';
    }
  }

  /** The one-hour rule: emails the link to everyone still at Step 1 an hour after registering. */
  async sendOverdueProfileLinks(now = new Date()): Promise<number> {
    const due = await this.userModel
      .find({
        role: Role.PRACTITIONER,
        'practitionerProfile.stage': 'REGISTERED',
        'practitionerProfile.profileLinkEmailSentAt': null,
        'practitionerProfile.registeredAt': { $lte: new Date(now.getTime() - COP_PROFILE_LINK_DELAY_MS) },
        'practitionerProfile.profileLinkExpiresAt': { $gt: now },
      })
      .select('_id')
      .limit(OVERDUE_BATCH)
      .lean()
      .exec();
    let sent = 0;
    for (const { _id } of due) {
      if ((await this.sendProfileLinkOnce(_id)) === 'SENT') sent++;
    }
    return sent;
  }

  /**
   * "Email me the link again", for someone who did Step 1 before and registers again. Needs both OTP passes
   * (read-only). Issues a new link (earlier ones stop working), valid for another 30 days. This explicit
   * re-send is not the automatic email 2; it only marks email 2 as sent if it had not gone out yet.
   */
  async resendProfileLink(dto: ResendProfileLinkDto): Promise<{ email: string }> {
    const unverified = await this.unverifiedContacts([
      { field: 'mobile', contact: dto.mobile, token: dto.mobileVerificationToken },
      { field: 'email', contact: dto.email, token: dto.emailVerificationToken },
    ]);
    if (unverified.length) throw this.notVerified(unverified);

    const user = await this.userModel
      .findOne({
        role: Role.PRACTITIONER,
        isDeleted: { $ne: true },
        'practitionerProfile.stage': 'REGISTERED',
        mobile: dto.mobile,
        email: exactIgnoreCase(dto.email),
      })
      .select('_id name email practitionerProfile.profileLinkNonce practitionerProfile.profileLinkExpiresAt')
      .lean()
      .exec();
    if (!user) throw new NotFoundException({ message: COP_MESSAGES.notFound, code: COP_ERROR_CODES.NOT_FOUND });

    const cooldown = await this.redisService.acquireLock(
      `cop:resend-link:${user._id.toHexString()}`,
      COP_RESEND_COOLDOWN_SECONDS * 1000,
    );
    if (!cooldown) {
      throw new HttpException({ message: COP_MESSAGES.resendCooldown, code: COP_ERROR_CODES.RESEND_COOLDOWN }, 429);
    }

    const now = new Date();
    const nonce = newProfileLinkNonce();
    const previous = {
      nonce: user.practitionerProfile?.profileLinkNonce ?? null,
      expiresAt: user.practitionerProfile?.profileLinkExpiresAt ?? null,
    };
    const rotated = await this.userModel
      .updateOne(
        { _id: user._id, 'practitionerProfile.stage': 'REGISTERED' },
        {
          $set: {
            'practitionerProfile.profileLinkNonce': nonce,
            'practitionerProfile.profileLinkExpiresAt': new Date(now.getTime() + COP_PROFILE_LINK_TTL_DAYS * DAY_MS),
          },
        },
      )
      .exec();
    // Step 2 was saved in the meantime: there is no link to send any more.
    if (!rotated.matchedCount)
      throw new NotFoundException({ message: COP_MESSAGES.notFound, code: COP_ERROR_CODES.NOT_FOUND });
    // The person has the link now, so the one-hour job must not send another.
    const marked = await this.userModel
      .updateOne(
        { _id: user._id, 'practitionerProfile.profileLinkEmailSentAt': null },
        { $set: { 'practitionerProfile.profileLinkEmailSentAt': now } },
      )
      .exec();

    try {
      await this.emails.sendCompleteProfile(
        user.email,
        user.name,
        buildProfileLinkToken(this.linkSecret(), user._id.toHexString(), nonce),
      );
    } catch (err) {
      this.logger.error(`CoP link re-send could not be queued for ${user._id.toHexString()}: ${String(err)}`);
      await this.undoResend(user._id, nonce, previous, marked.modifiedCount ? now : null);
      throw new ServiceUnavailableException('We could not send the email. Please try again.');
    }
    return { email: user.email };
  }

  // ─── Step 2: Complete your profile ──────────────────────────────────────────

  /** Parses and validates the multipart `data` field (the global ValidationPipe cannot see inside it). */
  async parseCompleteProfile(data: string): Promise<CompleteProfileDto> {
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      throw new BadRequestException('The form data could not be read.');
    }
    const dto = plainToInstance(CompleteProfileDto, raw);
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    if (errors.length) throw new BadRequestException(flattenValidationErrors(errors));
    return dto;
  }

  async completeProfile(dto: CompleteProfileDto, cvFile?: UploadedCv) {
    const holder = await this.findLinkHolder(dto.token);
    const parsed = parseProfileLinkToken(this.linkSecret(), dto.token)!;

    const workBlocks = await this.checkWorkBlocks(dto.workBlocks);
    const cv = cvFile ? await this.storeCv(holder._id, cvFile) : null;

    const now = new Date();
    const saved = await this.userModel
      .findOneAndUpdate(
        {
          _id: holder._id,
          'practitionerProfile.stage': 'REGISTERED',
          'practitionerProfile.profileLinkNonce': parsed.nonce,
          // The link must still be in date when the save happens, not only when the request came in.
          'practitionerProfile.profileLinkExpiresAt': { $gt: now },
        },
        {
          $set: {
            status: 'PENDING', // now in MoHUA's review queue
            'practitionerProfile.stage': 'SUBMITTED',
            'practitionerProfile.submittedAt': now,
            'practitionerProfile.workBlocks': workBlocks,
            'practitionerProfile.engagement': (dto.engagement as PractitionerEngagement | undefined) ?? null,
            'practitionerProfile.linkedin': dto.linkedin || null,
            'practitionerProfile.note': dto.note || null,
            'practitionerProfile.cv': cv,
            // The link has done its job.
            'practitionerProfile.profileLinkNonce': null,
            'practitionerProfile.profileLinkExpiresAt': null,
          },
        },
      )
      .select('_id')
      .lean()
      .exec();
    if (!saved) {
      // Another submission, a new link or expiry won: this upload belongs to no profile, so remove it.
      if (cv) await this.deleteCv(cv.key);
      throw this.linkInvalid();
    }

    try {
      await this.emails.sendApplicationReceived(holder.email, holder.name);
    } catch (err) {
      this.logger.error(`CoP email 3 could not be queued for ${holder._id.toHexString()}: ${String(err)}`);
    }
    return { email: holder.email, replyDays: COP_REPLY_DAYS };
  }

  /**
   * "Details of Work with ULBs": State 1 must be complete; an optional block (State 2, State 3, Others) is
   * checked only if something in it is filled in, and skipped when blank. ULBs must belong to the block's
   * States. Errors are keyed `workBlocks.<SLOT>.<field>`.
   */
  private async checkWorkBlocks(blocks: WorkBlockDto[]): Promise<PractitionerWorkBlock[]> {
    const errors: Record<string, string> = {};
    const bySlot = new Map<string, WorkBlockDto>();
    for (const b of blocks) {
      if (bySlot.has(b.slot)) errors[`workBlocks.${b.slot}`] = 'This block was sent twice.';
      bySlot.set(b.slot, b);
    }

    const filled: { slot: WorkBlockSlot; block: WorkBlockDto }[] = [];
    for (const slot of WORK_BLOCK_SLOTS) {
      const b = bySlot.get(slot);
      const key = (field: string) => `workBlocks.${slot}.${field}`;
      const blank = !b || (!b.stateIds.length && !b.ulbIds.length && !b.areas.length && !b.description);
      if (blank && slot !== 'STATE_1') continue;

      const stateIds = b?.stateIds ?? [];
      if (slot === 'OTHERS' ? !stateIds.length : stateIds.length !== 1) {
        errors[key('stateIds')] = slot === 'OTHERS' ? 'Choose at least one State.' : 'Choose a State.';
      }
      if (!b?.ulbIds.length) errors[key('ulbIds')] = 'Select at least one ULB.';
      if (!b?.areas.length) errors[key('areas')] = 'Select at least one area of work.';
      else if (b.areas.includes(OTHER_AREA) && !b.areasOther)
        errors[key('areasOther')] = 'Specify the other area of work.';
      else if (b.areasOther && b.areasOther.length < PRACTITIONER_LIMITS.areasOther.min) {
        errors[key('areasOther')] = 'Specify the other area of work.';
      }
      if (!b?.description) errors[key('description')] = 'Describe your work with the ULBs.';
      if (b) filled.push({ slot, block: b });
    }
    if (Object.keys(errors).length) throw this.invalidFields(errors);

    // Every ULB must be an active ULB of one of its block's States.
    for (const { slot, block } of filled) {
      const states = block.stateIds.map((id) => new Types.ObjectId(id));
      const activeStates = await this.stateModel.countDocuments({ _id: { $in: states }, isActive: { $ne: false } });
      if (activeStates !== states.length) errors[`workBlocks.${slot}.stateIds`] = 'Choose a State from the list.';
      const ulbs = await this.ulbModel.countDocuments({
        _id: { $in: block.ulbIds.map((id) => new Types.ObjectId(id)) },
        state: { $in: states },
        isActive: { $ne: false },
      });
      if (ulbs !== block.ulbIds.length) errors[`workBlocks.${slot}.ulbIds`] = 'Select ULBs of the chosen State(s).';
    }
    if (Object.keys(errors).length) throw this.invalidFields(errors);

    return filled.map(({ slot, block }) => ({
      slot,
      states: block.stateIds.map((id) => new Types.ObjectId(id)),
      ulbs: block.ulbIds.map((id) => new Types.ObjectId(id)),
      areas: block.areas as PractitionerArea[],
      areasOther: block.areas.includes(OTHER_AREA) ? (block.areasOther ?? null) : null,
      description: block.description ?? '',
    }));
  }

  /** A CV / firm profile: PDF only (checked by its first bytes, not just its name), up to 5 MB, private in S3. */
  private async storeCv(userId: Types.ObjectId, file: UploadedCv): Promise<PractitionerFile> {
    const isPdf = file.buffer?.subarray(0, 5).toString('latin1') === '%PDF-';
    if (!isPdf || file.size > PRACTITIONER_LIMITS.cvBytes) {
      throw this.invalidFields({ cv: 'Choose a PDF file of up to 5 MB.' });
    }
    const key = `cop-registration/cv/${userId.toHexString()}/${randomUUID()}.pdf`;
    await this.s3.uploadPrivate(key, file.buffer, 'application/pdf');
    return { key, name: (file.originalname || 'document.pdf').slice(0, 200), size: file.size };
  }

  private async deleteCv(key: string): Promise<void> {
    await this.s3.deleteObject(key).catch((err: unknown) => {
      this.logger.error(`Unused CoP CV ${key} could not be deleted: ${String(err)}`);
    });
  }

  /**
   * "Email me the link again" could not be queued: puts the earlier link back (if nothing changed since) and
   * lets the one-hour job send it again if this call had marked it sent. Failures are logged, not thrown.
   */
  private async undoResend(
    userId: Types.ObjectId,
    nonce: string,
    previous: { nonce: string | null; expiresAt: Date | null },
    markedAt: Date | null,
  ): Promise<void> {
    const id = userId.toHexString();
    const log = (what: string) => (err: unknown) =>
      this.logger.error(`CoP link re-send: could not ${what} for ${id}: ${String(err)}`);
    await this.userModel
      .updateOne(
        { _id: userId, 'practitionerProfile.stage': 'REGISTERED', 'practitionerProfile.profileLinkNonce': nonce },
        {
          $set: {
            'practitionerProfile.profileLinkNonce': previous.nonce,
            'practitionerProfile.profileLinkExpiresAt': previous.expiresAt,
          },
        },
      )
      .exec()
      .catch(log('restore the earlier link'));
    if (markedAt) {
      await this.userModel
        .updateOne(
          { _id: userId, 'practitionerProfile.profileLinkEmailSentAt': markedAt },
          { $set: { 'practitionerProfile.profileLinkEmailSentAt': null } },
        )
        .exec()
        .catch(log('reopen the automatic email'));
    }
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  private linkSecret(): string {
    const secret = this.config.get<string>('JWT_SECRET');
    if (!secret) throw new Error('JWT_SECRET is not set');
    return secret;
  }

  /** The practitioner a link token belongs to, if the link is still good (Step 1 done, not yet used, not expired). */
  private async findLinkHolder(token: string): Promise<LinkHolder> {
    const parsed = parseProfileLinkToken(this.linkSecret(), token);
    if (!parsed) throw this.linkInvalid();
    const holder = await this.userModel
      .findOne({
        _id: new Types.ObjectId(parsed.userId),
        role: Role.PRACTITIONER,
        isDeleted: { $ne: true },
        'practitionerProfile.stage': 'REGISTERED',
        'practitionerProfile.profileLinkNonce': parsed.nonce,
      })
      .select('_id name email practitionerProfile.profileLinkExpiresAt')
      .lean<LinkHolder>()
      .exec();
    if (!holder) throw this.linkInvalid();
    const expiresAt = holder.practitionerProfile?.profileLinkExpiresAt;
    if (!expiresAt || expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException({ message: COP_MESSAGES.linkExpired, code: COP_ERROR_CODES.LINK_EXPIRED });
    }
    return holder;
  }

  private linkInvalid(): BadRequestException {
    return new BadRequestException({ message: COP_MESSAGES.linkInvalid, code: COP_ERROR_CODES.LINK_INVALID });
  }

  private invalidFields(errors: Record<string, string>): BadRequestException {
    return new BadRequestException({
      message: Object.values(errors)[0],
      code: COP_ERROR_CODES.INVALID_FIELDS,
      data: { fields: Object.keys(errors), errors },
    });
  }

  /**
   * Uses up both OTP passes atomically; refuses (400) if either no longer matches its token. Returns a
   * `restore` that puts passes back, without overwriting a newer one or extending it, for a save that fails.
   */
  private async claimPasses(tokens: ContactToken[]) {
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
    if (!ttlsMs) throw this.notVerified(passes.map((p) => p.field));

    const claimedAt = Date.now();
    const expiresAt = ttlsMs.map((ttl) => (ttl === -1 ? null : claimedAt + ttl));
    const restore = async (fields: CopContactField[]) => {
      try {
        await Promise.all(
          passes.flatMap((p, i) => {
            if (!fields.includes(p.field)) return [];
            const exp = expiresAt[i];
            // -1 means "no expiry" to restoreIfAbsent, so use it only for a pass that never expired.
            if (exp === null) return [this.redisService.restoreIfAbsent(p.key, p.token, -1)];
            const remainingMs = exp - Date.now();
            return remainingMs > 0 ? [this.redisService.restoreIfAbsent(p.key, p.token, remainingMs)] : [];
          }),
        );
      } catch (err) {
        this.logger.warn(`Could not give back OTP passes for ${fields.join(', ')}: ${String(err)}`);
      }
    };
    return { restore };
  }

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
   * number. An email is taken, ignoring case, by a user who is not deleted, or by a soft-deleted user's
   * `originalEmail` (a delete scrambles `email` and keeps the real one there, which a reactivation restores).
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

/** class-validator errors as flat messages, like the global ValidationPipe returns them. */
function flattenValidationErrors(errors: ValidationError[], parent = ''): string[] {
  return errors.flatMap((e) => {
    const path = parent ? `${parent}.${e.property}` : e.property;
    const own = Object.values(e.constraints ?? {}).map((m) => (parent ? `${path}: ${m}` : m));
    return [...own, ...flattenValidationErrors(e.children ?? [], path)];
  });
}
