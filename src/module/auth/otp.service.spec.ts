jest.mock('bcrypt', () => ({
  compare: jest.fn(),
  hash: jest.fn().mockResolvedValue('hashed-otp'),
}));

import { ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import type { Response } from 'express';
import { EmailQueueService } from 'src/core/queue/email-queue/email-queue.service';
import { RedisService } from 'src/core/services/redis/redis.service';
import { UsersRepository } from 'src/module/users/users.repository';
import { AuthService } from './auth.service';
import { OtpService } from './otp.service';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const mockUser = {
  _id: { toString: () => 'user-id-123' },
  email: 'test@example.com',
  role: 'USER',
  mobile: '9876543210',
  accountantConatactNumber: '9876543210',
  isActive: true,
  toObject: function () {
    return { ...this };
  },
};

const FUTURE_ISO = new Date(Date.now() + 300_000).toISOString();
const PAST_ISO = new Date(Date.now() - 1_000).toISOString();

function makeState(
  overrides: Partial<{
    hashedOtp: string;
    expiresAt: string;
    verifyAttempts: number;
    resendCount: number;
  }> = {},
) {
  return JSON.stringify({
    hashedOtp: 'hashed-otp',
    purpose: 'login',
    identifier: 'test@example.com',
    createdAt: new Date().toISOString(),
    expiresAt: FUTURE_ISO,
    resendCount: 1,
    verifyAttempts: 0,
    ...overrides,
  });
}

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockUsersRepository = {
  findByIdentifier: jest.fn(),
  updateRefreshToken: jest.fn(),
  updatePassword: jest.fn(),
  updateProfile: jest.fn(),
  updateLastLogin: jest.fn(),
};

const mockAuthService = {
  generateTokens: jest.fn().mockResolvedValue({ accessToken: 'mock-token', refreshToken: 'mock-refresh' }),
  saveRefreshToken: jest.fn().mockResolvedValue(undefined),
  setRefreshCookie: jest.fn(),
};

const mockConfigService = {
  get: jest.fn((key: string) => {
    const map: Record<string, string> = {
      JWT_SECRET: 'secret',
      JWT_EXPIRES_IN: '15m',
      JWT_REFRESH_SECRET: 'refresh-secret',
      JWT_REFRESH_EXPIRES_IN: '7d',
      REFRESH_COOKIE_NAME: 'refresh_token',
      REFRESH_COOKIE_MAX_AGE_MS: '604800000',
      NODE_ENV: 'test',
      OTP_LENGTH: '6',
      OTP_TTL_SECONDS: '300',
      OTP_RESEND_COOLDOWN_SECONDS: '30',
      OTP_MAX_VERIFY_ATTEMPTS: '5',
      OTP_MAX_RESEND_ATTEMPTS: '3',
      OTP_LOCK_SECONDS: '900',
    };
    return map[key];
  }),
};

const mockRedisService = {
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
  ttl: jest.fn().mockResolvedValue(30),
  incrWithTtl: jest.fn().mockResolvedValue(1),
  claimAll: jest.fn().mockResolvedValue([60000]),
};

const mockEmailQueueService = {
  addEmailJob: jest.fn().mockResolvedValue(undefined),
};

const mockRes = { cookie: jest.fn() } as unknown as Response;

// ─── Test suite ───────────────────────────────────────────────────────────────

describe('OtpService', () => {
  let service: OtpService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OtpService,
        { provide: UsersRepository, useValue: mockUsersRepository },
        { provide: AuthService, useValue: mockAuthService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: EmailQueueService, useValue: mockEmailQueueService },
        { provide: RedisService, useValue: mockRedisService },
      ],
    }).compile();

    service = module.get<OtpService>(OtpService);
    jest.clearAllMocks();

    // Default: no lock, no cooldown, no existing state
    mockRedisService.get.mockResolvedValue(null);
    mockRedisService.set.mockResolvedValue(undefined);
    mockRedisService.del.mockResolvedValue(undefined);
    mockRedisService.incrWithTtl.mockResolvedValue(1);
    mockRedisService.claimAll.mockResolvedValue([60000]);

    mockAuthService.generateTokens.mockResolvedValue({ accessToken: 'mock-token', refreshToken: 'mock-refresh' });
    mockAuthService.saveRefreshToken.mockResolvedValue(undefined);
    mockAuthService.setRefreshCookie.mockImplementation(() => undefined);
    mockUsersRepository.updateRefreshToken.mockResolvedValue(undefined);
    mockUsersRepository.updatePassword.mockResolvedValue(undefined);
    mockUsersRepository.updateProfile.mockResolvedValue(undefined);
    mockUsersRepository.updateLastLogin.mockResolvedValue(undefined);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ─── sendOtp ──────────────────────────────────────────────────────────────

  describe('sendOtp()', () => {
    it('stores hashed OTP in Redis and returns success', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);

      const result = await service.sendOtp({ identifier: 'test@example.com' });

      expect(result.success).toBe(true);
      expect(result.message).toBe('OTP sent successfully');
      expect(mockRedisService.set).toHaveBeenCalledTimes(2); // state + cooldown
      expect(bcrypt.hash).toHaveBeenCalled();
    });

    it('returns success without touching Redis when user not found (anti-enumeration)', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue(null);

      const result = await service.sendOtp({ identifier: 'unknown@example.com' });

      expect(result.success).toBe(true);
      expect(mockRedisService.set).not.toHaveBeenCalled();
    });

    it('throws 429 when cooldown key exists in Redis', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      mockRedisService.get.mockImplementation((key: string) =>
        key.startsWith('otp:cooldown') ? Promise.resolve('1') : Promise.resolve(null),
      );

      await expect(service.sendOtp({ identifier: 'test@example.com' })).rejects.toThrow(
        new HttpException('Please wait before requesting another OTP.', 429),
      );
      expect(mockRedisService.set).not.toHaveBeenCalled();
    });

    it('throws 429 when lock key exists in Redis', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      mockRedisService.get.mockImplementation((key: string) =>
        key.startsWith('otp:lock') ? Promise.resolve('1') : Promise.resolve(null),
      );

      await expect(service.sendOtp({ identifier: 'test@example.com' })).rejects.toThrow(
        new HttpException('Too many attempts. Please try again later.', 429),
      );
    });

    it('throws 429 when resendCount has reached the max resend limit', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      // State already has resendCount = 3 (== OTP_MAX_RESEND_ATTEMPTS)
      mockRedisService.get.mockImplementation((key: string) =>
        key.startsWith('otp:state') ? Promise.resolve(makeState({ resendCount: 3 })) : Promise.resolve(null),
      );

      await expect(service.sendOtp({ identifier: 'test@example.com' })).rejects.toThrow(
        new HttpException('Maximum OTP requests reached. Please try again later.', 429),
      );
    });

    it('increments resendCount on a subsequent resend', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      mockRedisService.get.mockImplementation((key: string) =>
        key.startsWith('otp:state') ? Promise.resolve(makeState({ resendCount: 1 })) : Promise.resolve(null),
      );

      const result = await service.sendOtp({ identifier: 'test@example.com' });

      expect(result.success).toBe(true);
      const stateArg = mockRedisService.set.mock.calls[0][1];
      const parsed = typeof stateArg === 'string' ? JSON.parse(stateArg) : stateArg;
      expect(parsed.resendCount).toBe(2);
    });

    it('returns masked mobile and email', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);

      const result = await service.sendOtp({ identifier: 'test@example.com' });

      expect(result.mobile).toMatch(/\*/);
      expect(result.email).toMatch(/\*/);
    });

    it('sends a forgot-password OTP for a not-yet-onboarded (isNewUser) account — this is now their only way to get a password', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue({ ...mockUser, isNewUser: true });

      const result = await service.sendOtp({ identifier: 'test@example.com', purpose: 'forgot-password' });

      expect(result.message).toBe('OTP sent successfully');
      expect(mockRedisService.set).toHaveBeenCalledTimes(2); // state + cooldown
    });

    it('still sends a login OTP for a not-yet-onboarded user', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue({ ...mockUser, isNewUser: true });

      const result = await service.sendOtp({ identifier: 'test@example.com', purpose: 'login' });

      expect(result.message).toBe('OTP sent successfully');
      expect(mockRedisService.set).toHaveBeenCalledTimes(2); // state + cooldown
    });
  });

  // ─── verifyOtp ────────────────────────────────────────────────────────────

  describe('verifyOtp()', () => {
    /** Returns state JSON only for otp:state keys; null for lock/cooldown keys. */
    function stateOnlyGet(stateJson: string) {
      return (key: string) => (key.startsWith('otp:state') ? Promise.resolve(stateJson) : Promise.resolve(null));
    }

    it('returns access token and sanitized user on correct OTP', async () => {
      mockRedisService.get.mockImplementation(stateOnlyGet(makeState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      const result = await service.verifyOtp({ identifier: 'test@example.com', otp: '111111' }, mockRes);

      expect(result.token).toBe('mock-token');
      expect(result.user['password']).toBeUndefined();
      expect(result.user['otpHash']).toBeUndefined();
    });

    it('deletes OTP state from Redis after successful verification (no replay)', async () => {
      mockRedisService.get.mockImplementation(stateOnlyGet(makeState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await service.verifyOtp({ identifier: 'test@example.com', otp: '111111' }, mockRes);

      expect(mockRedisService.del).toHaveBeenCalledWith(expect.stringContaining('otp:state:login:test@example.com'));
    });

    it('throws 422 and increments verifyAttempts on wrong OTP', async () => {
      mockRedisService.get.mockImplementation(stateOnlyGet(makeState({ verifyAttempts: 0 })));
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '000000' }, mockRes)).rejects.toThrow(
        new HttpException('Invalid or expired OTP', 422),
      );

      // State was re-saved with incremented attempt count
      const stateArg = mockRedisService.set.mock.calls[0][1];
      const parsed = typeof stateArg === 'string' ? JSON.parse(stateArg) : stateArg;
      expect(parsed.verifyAttempts).toBe(1);
    });

    it('triggers lock and throws 429 after exhausting all verify attempts', async () => {
      // 4 previous failures — next wrong attempt should lock
      mockRedisService.get.mockImplementation(stateOnlyGet(makeState({ verifyAttempts: 4 })));
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '000000' }, mockRes)).rejects.toThrow(
        new HttpException('Too many attempts. Please request a new OTP.', 429),
      );

      expect(mockRedisService.set).toHaveBeenCalledWith(
        expect.stringContaining('otp:lock:login:test@example.com'),
        '1',
        900,
      );
    });

    it('throws 429 immediately when lock key already exists', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        key.startsWith('otp:lock') ? Promise.resolve('1') : Promise.resolve(null),
      );

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '111111' }, mockRes)).rejects.toThrow(
        new HttpException('Too many attempts. Please try again later.', 429),
      );
    });

    it('throws 422 when no OTP state exists in Redis', async () => {
      // All keys return null
      mockRedisService.get.mockResolvedValue(null);

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '111111' }, mockRes)).rejects.toThrow(
        new HttpException('Invalid or expired OTP', 422),
      );
    });

    it('throws 422 and cleans up Redis when OTP TTL has naturally expired', async () => {
      mockRedisService.get.mockImplementation(stateOnlyGet(makeState({ expiresAt: PAST_ISO })));

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '111111' }, mockRes)).rejects.toThrow(
        new HttpException('Invalid or expired OTP', 422),
      );

      expect(mockRedisService.del).toHaveBeenCalledWith(expect.stringContaining('otp:state:login:test@example.com'));
    });

    it('throws 429 when verifyAttempts already == maxVerifyAttempts before comparison', async () => {
      // verifyAttempts has already reached the cap (can happen if state was persisted at limit)
      mockRedisService.get.mockImplementation(stateOnlyGet(makeState({ verifyAttempts: 5 })));
      (bcrypt.compare as jest.Mock).mockResolvedValue(true); // even a correct OTP is blocked

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '111111' }, mockRes)).rejects.toThrow(
        new HttpException('Too many attempts. Please request a new OTP.', 429),
      );
    });

    it('throws UnauthorizedException when user disappears after OTP verification', async () => {
      mockRedisService.get.mockImplementation(stateOnlyGet(makeState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue(null);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '111111' }, mockRes)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  // ─── forgotPasswordReset ─────────────────────────────────────────────────────

  describe('forgotPasswordReset()', () => {
    const fpDto = {
      identifier: 'test@example.com',
      otp: '111111',
      newPassword: 'NewPass@1',
      confirmPassword: 'NewPass@1',
    };

    function makeFpState(
      overrides: Partial<{
        hashedOtp: string;
        expiresAt: string;
        verifyAttempts: number;
      }> = {},
    ) {
      return JSON.stringify({
        hashedOtp: 'hashed-otp',
        purpose: 'forgot-password',
        identifier: 'test@example.com',
        createdAt: new Date().toISOString(),
        expiresAt: FUTURE_ISO,
        resendCount: 1,
        verifyAttempts: 0,
        ...overrides,
      });
    }

    function fpStateOnlyGet(stateJson: string) {
      return (key: string) => (key.startsWith('otp:state') ? Promise.resolve(stateJson) : Promise.resolve(null));
    }

    it('updates password and returns success message on valid OTP', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-new-password');

      const result = await service.forgotPasswordReset(fpDto);

      expect(result).toEqual({ message: 'Password updated successfully' });
      expect(mockUsersRepository.updatePassword).toHaveBeenCalledWith('user-id-123', 'hashed-new-password');
    });

    it('clears isNewUser for a not-yet-onboarded account resetting its password for the first time', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue({ ...mockUser, isNewUser: true });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await service.forgotPasswordReset(fpDto);

      expect(mockUsersRepository.updateProfile).toHaveBeenCalledWith('user-id-123', { isNewUser: false });
    });

    it('does not touch isNewUser for an already-onboarded account', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue({ ...mockUser, isNewUser: false });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await service.forgotPasswordReset(fpDto);

      expect(mockUsersRepository.updateProfile).not.toHaveBeenCalled();
    });

    it('hashes the new password before saving', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await service.forgotPasswordReset(fpDto);

      expect(bcrypt.hash).toHaveBeenCalledWith(fpDto.newPassword, 10);
    });

    it('deletes OTP state from Redis after successful reset (no replay)', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue(mockUser);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await service.forgotPasswordReset(fpDto);

      expect(mockRedisService.del).toHaveBeenCalledWith(
        expect.stringContaining('otp:state:forgot-password:test@example.com'),
      );
    });

    it('throws 422 when no OTP state exists in Redis', async () => {
      mockRedisService.get.mockResolvedValue(null);

      await expect(service.forgotPasswordReset(fpDto)).rejects.toThrow(
        new HttpException('Invalid or expired OTP', 422),
      );
    });

    it('throws 422 and cleans up Redis when OTP TTL has naturally expired', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState({ expiresAt: PAST_ISO })));

      await expect(service.forgotPasswordReset(fpDto)).rejects.toThrow(
        new HttpException('Invalid or expired OTP', 422),
      );
      expect(mockRedisService.del).toHaveBeenCalledWith(
        expect.stringContaining('otp:state:forgot-password:test@example.com'),
      );
    });

    it('throws 429 immediately when lock key already exists', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        key.startsWith('otp:lock') ? Promise.resolve('1') : Promise.resolve(null),
      );

      await expect(service.forgotPasswordReset(fpDto)).rejects.toThrow(
        new HttpException('Too many attempts. Please try again later.', 429),
      );
    });

    it('throws 422 and increments verifyAttempts on wrong OTP', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState({ verifyAttempts: 0 })));
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.forgotPasswordReset(fpDto)).rejects.toThrow(
        new HttpException('Invalid or expired OTP', 422),
      );

      const stateArg = mockRedisService.set.mock.calls[0][1];
      const parsed = typeof stateArg === 'string' ? JSON.parse(stateArg) : stateArg;
      expect(parsed.verifyAttempts).toBe(1);
    });

    it('triggers lock and throws 429 after exhausting all verify attempts', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState({ verifyAttempts: 4 })));
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.forgotPasswordReset(fpDto)).rejects.toThrow(
        new HttpException('Too many attempts. Please request a new OTP.', 429),
      );

      expect(mockRedisService.set).toHaveBeenCalledWith(
        expect.stringContaining('otp:lock:forgot-password:test@example.com'),
        '1',
        900,
      );
    });

    it('throws 429 when verifyAttempts already == maxVerifyAttempts before comparison', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState({ verifyAttempts: 5 })));
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(service.forgotPasswordReset(fpDto)).rejects.toThrow(
        new HttpException('Too many attempts. Please request a new OTP.', 429),
      );
    });

    it('throws UnauthorizedException when user disappears after valid OTP', async () => {
      mockRedisService.get.mockImplementation(fpStateOnlyGet(makeFpState()));
      mockUsersRepository.findByIdentifier.mockResolvedValue(null);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(service.forgotPasswordReset(fpDto)).rejects.toThrow(UnauthorizedException);
    });
  });

  // ─── Contact-verify OTPs (mobile-verify / email-verify) ─────────────────────

  describe('contact-verify OTPs', () => {
    it('sends an email-verify OTP to an email with no user, keeping its state per caller IP + contact', async () => {
      const result = await service.sendOtp(
        { identifier: 'new.person@example.com', purpose: 'email-verify' },
        '203.0.113.5',
      );

      expect(mockUsersRepository.findByIdentifier).not.toHaveBeenCalled();
      expect(result).toEqual({ success: true, message: 'OTP sent successfully', email: 'ne********@example.com' });
      expect(mockRedisService.set).toHaveBeenCalledWith(
        'otp:state:email-verify:203.0.113.5|new.person@example.com',
        expect.objectContaining({ purpose: 'email-verify', resendCount: 1 }),
        300,
      );
      expect(mockRedisService.set).toHaveBeenCalledWith(
        'otp:cooldown:email-verify:203.0.113.5|new.person@example.com',
        '1',
        30,
      );
    });

    it("ignores another caller's cooldown, resend count and lockout for the same contact", async () => {
      // A stranger at 198.51.100.7 has hit the cooldown, the resend ceiling and a lockout for this contact.
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(
          key.includes('198.51.100.7|') ? (key.startsWith('otp:state') ? makeState({ resendCount: 3 }) : '1') : null,
        ),
      );

      await expect(
        service.sendOtp({ identifier: 'victim@example.com', purpose: 'email-verify' }, '203.0.113.5'),
      ).resolves.toMatchObject({ success: true });
    });

    it('does not find the OTP when verify comes from a different IP than the send', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key === 'otp:state:mobile-verify:203.0.113.5|9876543210' ? makeState({}) : null),
      );
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(
        service.verifyMobileOtp({ identifier: '9876543210', otp: '1111' }, '198.51.100.7'),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        service.verifyMobileOtp({ identifier: '9876543210', otp: '1111' }, '203.0.113.5'),
      ).resolves.toMatchObject({ success: true });
    });

    it.each([
      ['no @ at all', 'not-an-email'],
      ['a one-letter top-level domain the form refuses', 'a@b.c'],
      ['an address over 254 characters', `${'a'.repeat(250)}@example.com`],
    ])('rejects an email-verify OTP for %s, before sending anything', async (_label, identifier) => {
      await expect(service.sendOtp({ identifier, purpose: 'email-verify' })).rejects.toThrow(
        'Please provide a valid email address.',
      );
      expect(mockRedisService.set).not.toHaveBeenCalled();
    });

    it('sending an OTP leaves an existing pass alone, so a stranger cannot cancel it', async () => {
      await service.sendOtp({ identifier: '9876543210', purpose: 'mobile-verify' }, '203.0.113.5');

      expect(mockRedisService.del).not.toHaveBeenCalledWith('otp:verified:mobile-verify:9876543210');
    });

    it('applies the same cooldown as login to email-verify', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:cooldown') ? '1' : null),
      );

      await expect(
        service.sendOtp({ identifier: 'new.person@example.com', purpose: 'email-verify' }),
      ).rejects.toMatchObject({ status: 429 });
    });

    it('returns a one-time token, stores it under otp:verified for 30 minutes and clears the OTP state', async () => {
      const stored = makeState({}); // built once: makeState stamps the current time
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:state') ? stored : null),
      );
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      const result = await service.verifyEmailOtp({ identifier: 'New.Person@Example.com', otp: '1111' }, '203.0.113.5');

      expect(result.success).toBe(true);
      expect(result.verificationToken).toMatch(/^[0-9a-f]{48}$/);
      // The OTP is used up atomically (only if it is still exactly the state that was read).
      expect(mockRedisService.claimAll).toHaveBeenCalledWith(
        ['otp:state:email-verify:203.0.113.5|new.person@example.com'],
        [stored],
      );
      expect(mockRedisService.set).toHaveBeenCalledWith(
        'otp:verified:email-verify:new.person@example.com',
        result.verificationToken,
        1800,
      );
    });

    it('gives each pass a new token, so an earlier token stops working', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:state') ? makeState({}) : null),
      );
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      const first = await service.verifyMobileOtp({ identifier: '9876543210', otp: '1111' });
      const second = await service.verifyMobileOtp({ identifier: '9876543210', otp: '1111' });

      expect(second.verificationToken).not.toBe(first.verificationToken);
    });

    it('counts each send per caller IP + contact and per contact, for 24 hours, atomically', async () => {
      await service.sendOtp({ identifier: 'new.person@example.com', purpose: 'email-verify' }, '203.0.113.5');

      expect(mockRedisService.incrWithTtl).toHaveBeenCalledWith(
        'otp:daily:email-verify:203.0.113.5:new.person@example.com',
        86400,
      );
      expect(mockRedisService.incrWithTtl).toHaveBeenCalledWith(
        'otp:daily-contact:email-verify:new.person@example.com',
        86400,
      );
    });

    /** Counts the two daily counters report for this send. */
    const counts = (caller: number, contact: number) =>
      mockRedisService.incrWithTtl.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:daily-contact:') ? contact : caller),
      );

    it('refuses an 11th OTP from one caller to one contact and sends nothing', async () => {
      counts(11, 11);
      mockRedisService.ttl.mockResolvedValueOnce(3600);

      await expect(
        service.sendOtp({ identifier: 'new.person@example.com', purpose: 'email-verify' }, '203.0.113.5'),
      ).rejects.toMatchObject({
        status: 429,
        response: { code: 'OTP_DAILY_CAP', data: { retryAfterSeconds: 3600 } },
      });
      expect(mockRedisService.ttl).toHaveBeenCalledWith('otp:daily:email-verify:203.0.113.5:new.person@example.com');
      expect(mockRedisService.set).not.toHaveBeenCalled();
    });

    it("a request refused by the caller's own cap does not count against the contact", async () => {
      counts(11, 0);

      await expect(
        service.sendOtp({ identifier: 'new.person@example.com', purpose: 'email-verify' }, '203.0.113.5'),
      ).rejects.toMatchObject({ status: 429 });
      expect(mockRedisService.incrWithTtl).toHaveBeenCalledTimes(1);
      expect(mockRedisService.incrWithTtl).not.toHaveBeenCalledWith(
        'otp:daily-contact:email-verify:new.person@example.com',
        expect.anything(),
      );
    });

    it('refuses a 31st OTP to one contact even from a fresh IP, so many IPs cannot flood one inbox', async () => {
      counts(1, 31);
      mockRedisService.ttl.mockResolvedValueOnce(5000);

      await expect(
        service.sendOtp({ identifier: 'new.person@example.com', purpose: 'email-verify' }, '198.51.100.7'),
      ).rejects.toMatchObject({ status: 429, response: { code: 'OTP_DAILY_CAP', data: { retryAfterSeconds: 5000 } } });
      expect(mockRedisService.ttl).toHaveBeenCalledWith('otp:daily-contact:email-verify:new.person@example.com');
      expect(mockRedisService.set).not.toHaveBeenCalled();
    });

    it('sends when both counters are within their limits', async () => {
      counts(10, 30);

      await expect(
        service.sendOtp({ identifier: 'new.person@example.com', purpose: 'email-verify' }, '203.0.113.5'),
      ).resolves.toMatchObject({ success: true });
    });

    it('counts each verify attempt atomically before comparing, for as long as the OTP lives', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:state') ? makeState({}) : null),
      );
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.verifyMobileOtp({ identifier: '9876543210', otp: '0000' }, '203.0.113.5'),
      ).rejects.toMatchObject({ status: 422 });
      expect(mockRedisService.incrWithTtl).toHaveBeenCalledWith(
        'otp:attempts:mobile-verify:203.0.113.5|9876543210',
        expect.any(Number),
      );
      expect(mockRedisService.incrWithTtl.mock.invocationCallOrder[0]).toBeLessThan(
        (bcrypt.compare as jest.Mock).mock.invocationCallOrder[0],
      );
      // The failure is not written back into the OTP state (which parallel requests could overwrite).
      expect(mockRedisService.set).not.toHaveBeenCalled();
    });

    it('refuses without comparing once parallel attempts have passed the limit, and locks', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:state') ? makeState({}) : null),
      );
      mockRedisService.incrWithTtl.mockResolvedValue(6); // 5 other guesses already counted

      await expect(
        service.verifyMobileOtp({ identifier: '9876543210', otp: '1111' }, '203.0.113.5'),
      ).rejects.toMatchObject({ status: 429 });
      expect(bcrypt.compare).not.toHaveBeenCalled();
      expect(mockRedisService.set).toHaveBeenCalledWith('otp:lock:mobile-verify:203.0.113.5|9876543210', '1', 900);
      expect(mockRedisService.del).toHaveBeenCalledWith('otp:state:mobile-verify:203.0.113.5|9876543210');
    });

    it('locks after the 5th wrong guess', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:state') ? makeState({}) : null),
      );
      mockRedisService.incrWithTtl.mockResolvedValue(5);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.verifyMobileOtp({ identifier: '9876543210', otp: '0000' }, '203.0.113.5'),
      ).rejects.toMatchObject({ status: 429 });
      expect(mockRedisService.set).toHaveBeenCalledWith('otp:lock:mobile-verify:203.0.113.5|9876543210', '1', 900);
    });

    it('issues no token when a parallel verify already used the OTP up', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:state') ? makeState({}) : null),
      );
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      mockRedisService.claimAll.mockResolvedValue(null);

      await expect(
        service.verifyMobileOtp({ identifier: '9876543210', otp: '1111' }, '203.0.113.5'),
      ).rejects.toMatchObject({ status: 422 });
      expect(mockRedisService.set).not.toHaveBeenCalledWith(
        'otp:verified:mobile-verify:9876543210',
        expect.anything(),
        expect.anything(),
      );
    });

    it('does not report an email OTP as sent when it could not be queued, and allows an immediate retry', async () => {
      const original = mockConfigService.get.getMockImplementation()!;
      // Real delivery (production), everything else as in the test config.
      mockConfigService.get.mockImplementation((key: string) => (key === 'NODE_ENV' ? 'production' : original(key)));
      mockEmailQueueService.addEmailJob.mockRejectedValueOnce(new Error('queue down'));

      try {
        await expect(
          service.sendOtp({ identifier: 'new.person@example.com', purpose: 'email-verify' }, '203.0.113.5'),
        ).rejects.toMatchObject({ status: 503 });
        expect(mockRedisService.del).toHaveBeenCalledWith('otp:state:email-verify:203.0.113.5|new.person@example.com');
        expect(mockRedisService.del).toHaveBeenCalledWith(
          'otp:cooldown:email-verify:203.0.113.5|new.person@example.com',
        );
      } finally {
        mockConfigService.get.mockImplementation(original);
      }
    });

    it('does not record a pass on a wrong OTP', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:state') ? makeState({}) : null),
      );
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(service.verifyMobileOtp({ identifier: '9876543210', otp: '0000' })).rejects.toMatchObject({
        status: 422,
      });
      expect(mockRedisService.set).not.toHaveBeenCalledWith(
        'otp:verified:mobile-verify:9876543210',
        expect.anything(),
        expect.anything(),
      );
    });
  });

  // ─── PRACTITIONER sign-in gate ──────────────────────────────────────────────

  describe('PRACTITIONER users', () => {
    const practitioner = (status: string) => ({
      ...mockUser,
      role: 'PRACTITIONER',
      status,
      rejectReason: 'Incomplete',
    });
    const stateGet = (key: string) => Promise.resolve(key.startsWith('otp:state') ? makeState({}) : null);

    it.each([
      ['PENDING', 'login', "Your registration is waiting for MoHUA's review."],
      ['PENDING', 'forgot-password', "Your registration is waiting for MoHUA's review."],
      ['REJECTED', 'login', 'Your registration was not approved.'],
      ['REJECTED', 'forgot-password', 'Your registration was not approved.'],
      ['NA', 'login', 'Your registration is not complete.'],
      ['NA', 'forgot-password', 'Your registration is not complete.'],
    ])(
      'refuses a %s practitioner a %s OTP with a clear message, no reason, and sends nothing',
      async (status, purpose, message) => {
        mockUsersRepository.findByIdentifier.mockResolvedValue(practitioner(status));

        const sent = service.sendOtp({ identifier: 'test@example.com', purpose });

        await expect(sent).rejects.toBeInstanceOf(ForbiddenException);
        await expect(sent).rejects.toThrow(message);
        expect(mockRedisService.set).not.toHaveBeenCalled();
        expect(mockEmailQueueService.addEmailJob).not.toHaveBeenCalled();
      },
    );

    it('never sets a password for a PENDING practitioner through forgot-password reset', async () => {
      mockRedisService.get.mockImplementation((key: string) =>
        Promise.resolve(key.startsWith('otp:state') ? makeState({}) : null),
      );
      mockUsersRepository.findByIdentifier.mockResolvedValue(practitioner('PENDING'));
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(
        service.forgotPasswordReset({
          identifier: 'test@example.com',
          otp: '1111',
          newPassword: 'Secret@1234',
          confirmPassword: 'Secret@1234',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockUsersRepository.updatePassword).not.toHaveBeenCalled();
    });

    it('sends a login OTP to an APPROVED practitioner as usual', async () => {
      mockUsersRepository.findByIdentifier.mockResolvedValue(practitioner('APPROVED'));

      const result = await service.sendOtp({ identifier: 'test@example.com' });

      expect(result.message).toBe('OTP sent successfully');
    });

    it('never approves a PENDING practitioner through OTP login and issues no tokens', async () => {
      mockRedisService.get.mockImplementation(stateGet);
      mockUsersRepository.findByIdentifier.mockResolvedValue(practitioner('PENDING'));
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '1111' }, mockRes)).rejects.toThrow(
        'Waiting for admin action on request.',
      );
      expect(mockUsersRepository.updateProfile).not.toHaveBeenCalled();
      expect(mockAuthService.generateTokens).not.toHaveBeenCalled();
    });

    it('refuses OTP login to a practitioner who has not completed Step 2, pointing to the emailed link', async () => {
      mockRedisService.get.mockImplementation(stateGet);
      mockUsersRepository.findByIdentifier.mockResolvedValue(practitioner('NA'));
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(service.verifyOtp({ identifier: 'test@example.com', otp: '1111' }, mockRes)).rejects.toThrow(
        'Use the link we emailed you to complete your profile.',
      );
      expect(mockAuthService.generateTokens).not.toHaveBeenCalled();
    });

    it('signs in an APPROVED practitioner without changing its profile flags', async () => {
      mockRedisService.get.mockImplementation(stateGet);
      mockUsersRepository.findByIdentifier.mockResolvedValue(practitioner('APPROVED'));
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      const result = await service.verifyOtp({ identifier: 'test@example.com', otp: '1111' }, mockRes);

      expect(result.token).toBe('mock-token');
      expect(mockUsersRepository.updateProfile).not.toHaveBeenCalled();
    });

    it('still approves a PENDING user of another role on OTP login (unchanged behaviour)', async () => {
      mockRedisService.get.mockImplementation(stateGet);
      mockUsersRepository.findByIdentifier.mockResolvedValue({ ...mockUser, status: 'PENDING' });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await service.verifyOtp({ identifier: 'test@example.com', otp: '1111' }, mockRes);

      expect(mockUsersRepository.updateProfile).toHaveBeenCalledWith('user-id-123', {
        isXVIFCProfileVerified: true,
        status: 'APPROVED',
        isActive: true,
      });
    });
  });
});
