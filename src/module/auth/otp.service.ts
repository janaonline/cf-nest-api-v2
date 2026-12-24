import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { isEmail } from 'class-validator';
import { randomBytes } from 'crypto';
import type { Response } from 'express';
import axios from 'axios';
import { EmailQueueService } from 'src/core/queue/email-queue/email-queue.service';
import { RedisService } from 'src/core/services/redis/redis.service';
import { UsersRepository } from 'src/module/users/users.repository';
import { AuthService } from './auth.service';
import { Role } from './enum/role.enum';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SendOtpDto } from './dto/send-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { AuthResponse } from './types/auth-tokens.type';
import { generateOtp, getOtpConfig } from './otp/otp.config';
import {
  OtpState,
  callerScope,
  normalizeIdentifier,
  otpCooldownKey,
  otpDailyContactKey,
  otpAttemptsKey,
  otpDailyKey,
  otpLockKey,
  otpStateKey,
  otpVerifiedKey,
} from './otp/otp-redis.types';

/** Contact-ownership OTP purposes: no user lookup, no tokens; a pass is recorded under otpVerifiedKey. */
type ContactVerifyPurpose = 'mobile-verify' | 'email-verify';

/** A passed contact-verify OTP: the one-time token a later form submit must present. */
export interface ContactVerifyResult {
  success: true;
  verificationToken: string;
}

const MOBILE_REGEX = /^[6-9]\d{9}$/;
const EMAIL_MAX_LENGTH = 254;

@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    private readonly usersRepository: UsersRepository,
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
    private readonly emailQueueService: EmailQueueService,
    private readonly redisService: RedisService,
  ) {}

  // ─── Public API ────────────────────────────────────────────────────────────

  /** `clientIp` (req.ip) scopes the contact-verify daily cap per caller; other purposes ignore it. */
  async sendOtp(
    dto: SendOtpDto,
    clientIp?: string,
  ): Promise<{
    success: boolean;
    message: string;
    mobile?: string;
    email?: string;
  }> {
    const purpose = dto.purpose ?? 'login';
    const id = normalizeIdentifier(dto.identifier);
    const cfg = getOtpConfig(this.configService);

    // mobile-verify / email-verify: no DB lookup — send OTP to any valid contact for an ownership check
    if (purpose === 'mobile-verify' || purpose === 'email-verify') {
      return this.sendContactVerifyOtp(purpose, id, cfg, clientIp ?? 'unknown');
    }

    // Always return success shape even when user not found (no enumeration)
    const user = await this.usersRepository.findByIdentifier(id);
    if (!user) return { success: true, message: 'OTP sent if account exists' };
    // A practitioner MoHUA has not approved gets no OTP to sign in or reset a password with, and a clear
    // reason why. (The public auth/check-user already returns every account's status, so a silent reply
    // would hide nothing and only leave the person waiting for an OTP.) No rejection reason: the caller
    // has not proven they own the account.
    if (!this.practitionerMayLogIn(user)) throw new ForbiddenException(this.practitionerRefusal(user));

    await this.assertNotLocked(purpose, id);
    await this.assertCooldownClear(purpose, id);

    const existingState = await this.readOtpState(purpose, id);
    const resendCount = existingState?.resendCount ?? 0;

    if (resendCount >= cfg.maxResendAttempts) {
      const retryAfterSeconds = await this.redisService.ttl(otpStateKey(purpose, id));
      throw new HttpException(
        {
          message: 'Maximum OTP requests reached. Please try again later.',
          code: 'OTP_RESEND_CEILING',
          data: { retryAfterSeconds: Math.max(retryAfterSeconds, 0) },
        },
        429,
      );
    }

    const otp = generateOtp(cfg.length, cfg.isProduction);
    const hashedOtp = await bcrypt.hash(otp, 10);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + cfg.ttlSeconds * 1000);

    const state: OtpState = {
      hashedOtp,
      purpose,
      identifier: id,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      resendCount: resendCount + 1,
      verifyAttempts: 0,
    };

    await this.redisService.set(otpStateKey(purpose, id), state, cfg.ttlSeconds);
    // Cooldown key expires independently of the main state TTL
    await this.redisService.set(otpCooldownKey(purpose, id), '1', cfg.resendCooldownSeconds);

    await this.dispatchOtp(user, otp, cfg.isProduction, cfg.ttlSeconds);

    if (!cfg.isProduction) {
      this.logger.debug(`[DEV] OTP for ${id}: ${otp}`);
    }
    return {
      success: true,
      message: 'OTP sent successfully',
      mobile: this.maskMobile(this.resolveContactMobile(user) ?? ''),
      email: this.maskEmail(user.email),
    };
  }

  async verifyOtp(dto: VerifyOtpDto, res: Response): Promise<AuthResponse> {
    const purpose = 'login';
    const id = normalizeIdentifier(dto.identifier);
    const cfg = getOtpConfig(this.configService);

    await this.assertNotLocked(purpose, id);

    const state = await this.readOtpState(purpose, id);
    if (!state) throw new HttpException('Invalid or expired OTP', 422);

    if (new Date() > new Date(state.expiresAt)) {
      await this.redisService.del(otpStateKey(purpose, id));
      throw new HttpException('Invalid or expired OTP', 422);
    }

    if (state.verifyAttempts >= cfg.maxVerifyAttempts) {
      await this.triggerLock(purpose, id, cfg.lockSeconds);
      throw new HttpException(
        { message: 'Too many attempts. Please request a new OTP.', data: { retryAfterSeconds: cfg.lockSeconds } },
        429,
      );
    }

    // bcrypt.compare provides constant-time comparison
    const valid = await bcrypt.compare(dto.otp, state.hashedOtp);

    if (!valid) {
      state.verifyAttempts += 1;

      if (state.verifyAttempts >= cfg.maxVerifyAttempts) {
        await this.triggerLock(purpose, id, cfg.lockSeconds);
        await this.redisService.del(otpStateKey(purpose, id));
        throw new HttpException(
          { message: 'Too many attempts. Please request a new OTP.', data: { retryAfterSeconds: cfg.lockSeconds } },
          429,
        );
      }

      // Persist updated attempt count; recalculate remaining TTL to avoid extending it
      const remainingTtl = Math.max(1, Math.ceil((new Date(state.expiresAt).getTime() - Date.now()) / 1000));
      await this.redisService.set(otpStateKey(purpose, id), state, remainingTtl);
      throw new HttpException('Invalid or expired OTP', 422);
    }

    // ── Success path ──────────────────────────────────────────────────────────
    // Remove OTP state immediately so it cannot be replayed
    await this.redisService.del(otpStateKey(purpose, id));

    const user = await this.usersRepository.findByIdentifier(id);
    if (!user) throw new UnauthorizedException('User not found');
    this.assertPractitionerMayLogIn(user);

    const userId = (user._id as { toString(): string }).toString();
    // An OTP login counts as profile verification for every other role, and approves a PENDING user.
    // A PRACTITIONER is approved only by MoHUA's review, so this path must never touch its status.
    if (user.role !== Role.PRACTITIONER) {
      await this.usersRepository.updateProfile(userId, {
        isXVIFCProfileVerified: true,
        status: 'APPROVED',
        isActive: true,
      });
    }

    const tokens = await this.authService.generateTokens(userId, 'WEB');
    await this.authService.saveRefreshToken(userId, tokens.refreshToken);
    await this.usersRepository.updateLastLogin(userId);
    this.authService.setRefreshCookie(res, tokens.refreshToken);

    return { token: tokens.accessToken, user: this.sanitizeUser(user) };
  }

  async forgotPasswordReset(dto: ResetPasswordDto): Promise<{ message: string }> {
    const purpose = 'forgot-password';
    const id = normalizeIdentifier(dto.identifier);
    const cfg = getOtpConfig(this.configService);

    await this.assertNotLocked(purpose, id);

    const state = await this.readOtpState(purpose, id);
    if (!state) throw new HttpException('Invalid or expired OTP', 422);

    if (new Date() > new Date(state.expiresAt)) {
      await this.redisService.del(otpStateKey(purpose, id));
      throw new HttpException('Invalid or expired OTP', 422);
    }

    if (state.verifyAttempts >= cfg.maxVerifyAttempts) {
      await this.triggerLock(purpose, id, cfg.lockSeconds);
      throw new HttpException(
        { message: 'Too many attempts. Please request a new OTP.', data: { retryAfterSeconds: cfg.lockSeconds } },
        429,
      );
    }

    const valid = await bcrypt.compare(dto.otp, state.hashedOtp);

    if (!valid) {
      state.verifyAttempts += 1;

      if (state.verifyAttempts >= cfg.maxVerifyAttempts) {
        await this.triggerLock(purpose, id, cfg.lockSeconds);
        await this.redisService.del(otpStateKey(purpose, id));
        throw new HttpException(
          { message: 'Too many attempts. Please request a new OTP.', data: { retryAfterSeconds: cfg.lockSeconds } },
          429,
        );
      }

      const remainingTtl = Math.max(1, Math.ceil((new Date(state.expiresAt).getTime() - Date.now()) / 1000));
      await this.redisService.set(otpStateKey(purpose, id), state, remainingTtl);
      throw new HttpException('Invalid or expired OTP', 422);
    }

    await this.redisService.del(otpStateKey(purpose, id));

    const user = await this.usersRepository.findByIdentifier(id);
    if (!user) throw new UnauthorizedException('User not found');
    // No password for a practitioner MoHUA has not approved (sendOtp already sends them no OTP).
    this.assertPractitionerMayLogIn(user);

    const userId = (user._id as { toString(): string }).toString();
    const hashedPassword = await bcrypt.hash(dto.newPassword, 10);
    await this.usersRepository.updatePassword(userId, hashedPassword);
    // This is now the only way a freshly-provisioned account (isNewUser) ever gets a real
    // password, so clear the flag here rather than leaving it stuck true until a separate
    // set-new-password call that may never come.
    if (user.isNewUser) await this.usersRepository.updateProfile(userId, { isNewUser: false });

    return { message: 'Password updated successfully' };
  }

  // ─── Contact-verify OTPs (no DB lookup, no auth tokens) ────────────────────
  // mobile-verify sends by SMS, email-verify by email, with the same config (length, TTL, cooldown, resend
  // cap, lockout) as login. Because anyone can ask for an OTP to any contact, everything about an OTP in
  // flight (its state, cooldown, resend count and lockout) is kept per caller IP + contact (`callerScope`),
  // so a stranger's requests can never cancel, rate-limit or lock out the person's own OTP. Two daily caps
  // also apply (see assertUnderDailyCap). A pass stores a random one-time verification token under
  // otpVerifiedKey (per contact) and returns it to the caller; a later form submit must present it (see
  // web/cop-registration). Sending an OTP never touches an existing pass. Verify must come from the same
  // IP as the send; if the IP changes in between, the person is asked for a new OTP.

  private async sendContactVerifyOtp(
    purpose: ContactVerifyPurpose,
    id: string,
    cfg: ReturnType<typeof getOtpConfig>,
    clientIp: string,
  ): Promise<{ success: boolean; message: string; mobile?: string; email?: string }> {
    if (purpose === 'mobile-verify' && !MOBILE_REGEX.test(id)) {
      throw new BadRequestException('Please provide a valid 10-digit mobile number.');
    }
    // Same rules as the forms that use the pass (e.g. CreateCopRegistrationDto: @IsEmail, at most 254).
    if (purpose === 'email-verify' && !(id.length <= EMAIL_MAX_LENGTH && isEmail(id))) {
      throw new BadRequestException('Please provide a valid email address.');
    }

    const scope = callerScope(clientIp, id);
    await this.assertNotLocked(purpose, scope);
    await this.assertCooldownClear(purpose, scope);

    const existingState = await this.readOtpState(purpose, scope);
    const resendCount = existingState?.resendCount ?? 0;

    if (resendCount >= cfg.maxResendAttempts) {
      const retryAfterSeconds = await this.redisService.ttl(otpStateKey(purpose, scope));
      throw new HttpException(
        {
          message: 'Maximum OTP requests reached. Please try again later.',
          code: 'OTP_RESEND_CEILING',
          data: { retryAfterSeconds: Math.max(retryAfterSeconds, 0) },
        },
        429,
      );
    }

    await this.assertUnderDailyCap(purpose, clientIp, id, cfg);

    const otp = generateOtp(cfg.length, cfg.isProduction);
    const hashedOtp = await bcrypt.hash(otp, 10);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + cfg.ttlSeconds * 1000);

    const state: OtpState = {
      hashedOtp,
      purpose,
      identifier: id,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      resendCount: resendCount + 1,
      verifyAttempts: 0,
    };

    await this.redisService.set(otpStateKey(purpose, scope), state, cfg.ttlSeconds);
    await this.redisService.set(otpCooldownKey(purpose, scope), '1', cfg.resendCooldownSeconds);
    // A new OTP starts its wrong-guess count again.
    await this.redisService.del(otpAttemptsKey(purpose, scope));

    if (cfg.isProduction) {
      if (purpose === 'mobile-verify') {
        await this.sendSms(id, otp);
      } else {
        try {
          await this.queueOtpEmail(id, otp, cfg.ttlSeconds);
        } catch (err) {
          // Nothing was sent: undo this OTP and its cooldown so the person can ask again straight away,
          // and do not report "sent".
          this.logger.error('Email-verify OTP could not be queued', err);
          await this.redisService.del(otpStateKey(purpose, scope));
          await this.redisService.del(otpCooldownKey(purpose, scope));
          throw new ServiceUnavailableException('We could not send the OTP email. Please try again.');
        }
      }
    } else {
      this.logger.debug(`[DEV] ${purpose} OTP for ${id}: ${otp}`);
    }

    return purpose === 'mobile-verify'
      ? { success: true, message: 'OTP sent successfully', mobile: this.maskMobile(id) }
      : { success: true, message: 'OTP sent successfully', email: this.maskEmail(id) };
  }

  /** `clientIp` must be the same caller IP the OTP was sent from (req.ip). */
  async verifyMobileOtp(dto: VerifyOtpDto, clientIp?: string): Promise<ContactVerifyResult> {
    return this.verifyContactOtp('mobile-verify', dto, clientIp ?? 'unknown');
  }

  /** `clientIp` must be the same caller IP the OTP was sent from (req.ip). */
  async verifyEmailOtp(dto: VerifyOtpDto, clientIp?: string): Promise<ContactVerifyResult> {
    return this.verifyContactOtp('email-verify', dto, clientIp ?? 'unknown');
  }

  private async verifyContactOtp(
    purpose: ContactVerifyPurpose,
    dto: VerifyOtpDto,
    clientIp: string,
  ): Promise<ContactVerifyResult> {
    const id = normalizeIdentifier(dto.identifier);
    const scope = callerScope(clientIp, id);
    const cfg = getOtpConfig(this.configService);
    const stateKey = otpStateKey(purpose, scope);
    const attemptsKey = otpAttemptsKey(purpose, scope);

    await this.assertNotLocked(purpose, scope);

    const raw = await this.redisService.get(stateKey);
    const state = raw ? this.parseOtpState(raw) : null;
    if (!raw || !state) throw new HttpException('Invalid or expired OTP', 422);

    const remainingSeconds = Math.ceil((new Date(state.expiresAt).getTime() - Date.now()) / 1000);
    if (remainingSeconds <= 0) {
      await this.redisService.del(stateKey);
      throw new HttpException('Invalid or expired OTP', 422);
    }

    // Count this attempt atomically BEFORE comparing, so parallel guesses cannot overwrite each other's
    // count and get more than maxVerifyAttempts comparisons. The counter lives as long as the OTP.
    const attempt = await this.redisService.incrWithTtl(attemptsKey, remainingSeconds);
    const tooManyAttempts = async () => {
      await this.triggerLock(purpose, scope, cfg.lockSeconds);
      await this.redisService.del(stateKey);
      await this.redisService.del(attemptsKey);
      return new HttpException(
        { message: 'Too many attempts. Please request a new OTP.', data: { retryAfterSeconds: cfg.lockSeconds } },
        429,
      );
    };
    if (attempt > cfg.maxVerifyAttempts) throw await tooManyAttempts();

    const valid = await bcrypt.compare(dto.otp, state.hashedOtp);
    if (!valid) {
      if (attempt >= cfg.maxVerifyAttempts) throw await tooManyAttempts();
      throw new HttpException('Invalid or expired OTP', 422);
    }

    // Use the OTP up atomically: only the request that removes this exact state issues a token, so two
    // parallel correct verifies cannot both succeed (the second would replace the first one's token).
    const consumed = await this.redisService.claimAll([stateKey], [raw]);
    if (!consumed) throw new HttpException('Invalid or expired OTP', 422);
    await this.redisService.del(attemptsKey);

    // A new pass replaces any earlier one, so only the latest token for this contact works.
    const verificationToken = randomBytes(24).toString('hex');
    await this.redisService.set(otpVerifiedKey(purpose, id), verificationToken, cfg.verifiedTtlSeconds);
    return { success: true, verificationToken };
  }

  /**
   * Counts a send that is about to happen against two 24-hour caps; refuses with 429 once either is
   * passed:
   * - per caller IP + contact (OTP_DAILY_CAP, 10): a person's own retries;
   * - per contact from all callers (OTP_DAILY_CONTACT_CAP, 30): bounds how many OTPs one inbox or number
   *   can be sent, even from many IPs.
   * The per-contact counter only counts OTPs that are actually sent: a request this caller's own cap
   * refuses does not raise it. So blocking a contact for a day takes 30 real sends, from at least 3 IPs.
   */
  private async assertUnderDailyCap(
    purpose: ContactVerifyPurpose,
    clientIp: string,
    id: string,
    cfg: ReturnType<typeof getOtpConfig>,
  ): Promise<void> {
    const day = 24 * 60 * 60;
    const callerKey = otpDailyKey(purpose, clientIp, id);
    const callerCount = await this.redisService.incrWithTtl(callerKey, day);
    if (callerCount > cfg.dailyCap) throw await this.dailyCapReached(callerKey);

    const contactKey = otpDailyContactKey(purpose, id);
    const contactCount = await this.redisService.incrWithTtl(contactKey, day);
    if (contactCount > cfg.dailyContactCap) throw await this.dailyCapReached(contactKey);
  }

  private async dailyCapReached(key: string): Promise<HttpException> {
    const retryAfterSeconds = await this.redisService.ttl(key);
    return new HttpException(
      {
        message: 'Too many OTPs were sent to this contact today. Please try again later.',
        code: 'OTP_DAILY_CAP',
        data: { retryAfterSeconds: Math.max(retryAfterSeconds, 0) },
      },
      429,
    );
  }

  /** A PRACTITIONER may sign in only once MoHUA has approved the registration; every other role may. */
  private practitionerMayLogIn(user: { role?: string; status?: string }): boolean {
    return user.role !== Role.PRACTITIONER || user.status === 'APPROVED';
  }

  /**
   * verifyOtp's gate: refuses a practitioner MoHUA has not approved, with the same messages as password
   * login (login.service.ts). Scoped to this role on purpose: OTP login still approves PENDING users of
   * every other role, which records created by the older app may rely on.
   */
  private assertPractitionerMayLogIn(user: { role?: string; status?: string; rejectReason?: string }): void {
    if (this.practitionerMayLogIn(user)) return;
    if (user.status === 'REJECTED') {
      throw new ForbiddenException(`Your request has been rejected. Reason: ${user.rejectReason ?? ''}`);
    }
    throw new ForbiddenException(
      user.status === 'NA' ? this.practitionerRefusal(user) : 'Waiting for admin action on request.',
    );
  }

  /**
   * Why a practitioner MoHUA has not approved cannot sign in, without the rejection reason (the caller of
   * sendOtp has not proven they own the account). NA = Step 1 done, Step 2 not yet (CoP registration).
   */
  private practitionerRefusal(user: { status?: string }): string {
    if (user.status === 'REJECTED') return 'Your registration was not approved.';
    if (user.status === 'NA')
      return 'Your registration is not complete. Use the link we emailed you to complete your profile.';
    return "Your registration is waiting for MoHUA's review.";
  }

  // ─── Redis state helpers ────────────────────────────────────────────────────

  private async readOtpState(purpose: string, id: string): Promise<OtpState | null> {
    const raw = await this.redisService.get(otpStateKey(purpose, id));
    return raw ? this.parseOtpState(raw) : null;
  }

  private parseOtpState(raw: string): OtpState | null {
    try {
      return JSON.parse(raw) as OtpState;
    } catch {
      return null;
    }
  }

  private async assertNotLocked(purpose: string, id: string): Promise<void> {
    const locked = await this.redisService.get(otpLockKey(purpose, id));
    if (!locked) return;
    const retryAfterSeconds = await this.redisService.ttl(otpLockKey(purpose, id));
    throw new HttpException(
      {
        message: 'Too many attempts. Please try again later.',
        code: 'OTP_LOCKED',
        data: { retryAfterSeconds: Math.max(retryAfterSeconds, 0) },
      },
      429,
    );
  }

  private async assertCooldownClear(purpose: string, id: string): Promise<void> {
    const cooling = await this.redisService.get(otpCooldownKey(purpose, id));
    if (!cooling) return;
    const retryAfterSeconds = await this.redisService.ttl(otpCooldownKey(purpose, id));
    throw new HttpException(
      {
        // A live, still-valid OTP is guaranteed to exist while this cooldown is active — the
        // cooldown key is set at the exact same instant as the (much longer-TTL) OTP state, so
        // this is the ONE 429 code the frontend can safely treat as "go enter the OTP you already
        // have" rather than "stay put" — see forgot-password.component.ts's onContinue().
        message: 'Please wait before requesting another OTP.',
        code: 'OTP_COOLDOWN_ACTIVE',
        data: { retryAfterSeconds: Math.max(retryAfterSeconds, 0) },
      },
      429,
    );
  }

  private async triggerLock(purpose: string, id: string, lockSeconds: number): Promise<void> {
    await this.redisService.set(otpLockKey(purpose, id), '1', lockSeconds);
    this.logger.warn(`OTP lockout triggered for ${purpose}:${id}`);
  }

  // ─── OTP dispatch ──────────────────────────────────────────────────────────

  private resolveContactMobile(
    user: NonNullable<Awaited<ReturnType<UsersRepository['findByIdentifier']>>>,
  ): string | null {
    const candidates = [
      user.mobile,
      user.accountantConatactNumber,
      user.commissionerConatactNumber,
      user.departmentContactNumber,
    ];
    return candidates.find((n) => n && this.isValidPhone(n)) ?? null;
  }

  private async dispatchOtp(
    user: Awaited<ReturnType<UsersRepository['findByIdentifier']>>,
    otp: string,
    isProduction: boolean,
    ttlSeconds: number,
  ): Promise<void> {
    if (!user || !isProduction) return;
    const mobile = this.resolveContactMobile(user);
    if (mobile) await this.sendSms(mobile, otp);
    if (user.email) await this.sendOtpEmail(user.email, otp, ttlSeconds);
  }

  private isValidPhone(mobile: string): boolean {
    return /^\d{10}$/.test(String(mobile).trim());
  }

  private async sendSms(mobile: string, otp: string): Promise<void> {
    const authKey = this.configService.get<string>('MSG91_AUTH_KEY');
    const templateId = this.configService.get<string>('TEMPLATE_ID');
    const senderId = this.configService.get<string>('MSG91_SENDER_ID');
    if (!authKey) {
      this.logger.warn('MSG91_AUTH_KEY not configured — skipping SMS');
      return;
    }
    try {
      await axios.get('https://api.msg91.com/api/v5/otp', {
        params: { template_id: templateId, mobile: `91${mobile}`, authkey: authKey, otp, sender: senderId },
      });
    } catch (err) {
      this.logger.error('SMS OTP send failed', err);
    }
  }

  private async sendOtpEmail(to: string, otp: string, ttlSeconds: number): Promise<void> {
    try {
      await this.queueOtpEmail(to, otp, ttlSeconds);
    } catch (err) {
      this.logger.error('Email OTP send failed', err);
    }
  }

  /** Queues the OTP email; throws if it could not be queued (sendOtpEmail swallows that, contact-verify does not). */
  private async queueOtpEmail(to: string, otp: string, ttlSeconds: number): Promise<void> {
    await this.emailQueueService.addEmailJob({
      to,
      subject: 'CityFinance - Your email verification code',
      templateName: 'otp',
      mailData: { otp, validityMinutes: Math.round(ttlSeconds / 60) },
    });
  }

  // ─── Formatting helpers ─────────────────────────────────────────────────────

  private maskMobile(mobile = ''): string {
    const s = String(mobile);
    if (!s || s.length <= 4) return s.replace(/\d/g, '*');
    return `${s.slice(0, 2)}${'*'.repeat(Math.max(0, s.length - 4))}${s.slice(-2)}`;
  }

  private maskEmail(email = ''): string {
    const atIdx = email.indexOf('@');
    if (atIdx === -1) return email;
    const local = email.slice(0, atIdx);
    const domain = email.slice(atIdx + 1);
    return `${local.slice(0, 2)}${'*'.repeat(Math.max(0, local.length - 2))}@${domain}`;
  }

  private sanitizeUser(
    user: NonNullable<Awaited<ReturnType<UsersRepository['findByIdentifier']>>>,
  ): Record<string, unknown> {
    const obj = (
      typeof (user as unknown as { toObject?: () => Record<string, unknown> }).toObject === 'function'
        ? (user as unknown as { toObject: () => Record<string, unknown> }).toObject()
        : { ...(user as unknown as Record<string, unknown>) }
    ) as Record<string, unknown>;
    const sensitiveFields = [
      'password',
      'refreshTokenHash',
      'otpHash',
      'otpAttempts',
      'otpExpiresAt',
      'loginAttempts',
      'lockUntil',
      'isLocked',
      'passwordHistory',
      'passwordExpires',
    ];
    for (const f of sensitiveFields) delete obj[f];
    return obj;
  }
}
