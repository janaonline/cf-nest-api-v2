jest.mock('bcrypt', () => ({ hash: jest.fn().mockResolvedValue('unusable-hash') }));

import { BadRequestException, ConflictException } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { RedisService } from 'src/core/services/redis/redis.service';
import { Role } from 'src/module/auth/enum/role.enum';
import { State } from 'src/schemas/state.schema';
import { User } from 'src/schemas/user/user.schema';
import { COP_CONSENT_VERSION, COP_ERROR_CODES } from './cop-registration.constants';
import { CopRegistrationService } from './cop-registration.service';
import { CreateCopRegistrationDto } from './dto/create-cop-registration.dto';

const STATE_ID = new Types.ObjectId().toString();
const MOBILE_TOKEN = 'a'.repeat(48);
const EMAIL_TOKEN = 'b'.repeat(48);
const MOBILE_KEY = 'otp:verified:mobile-verify:9876543210';
const EMAIL_KEY = 'otp:verified:email-verify:asha@example.com';

const baseDto = (): CreateCopRegistrationDto => ({
  name: 'Asha Rao',
  qualification: 'Chartered Accountant',
  icaiMembershipNo: '012345',
  firm: 'Rao & Co',
  stateId: STATE_ID,
  city: 'Pune',
  expertise: ['Audit', 'Budgeting'],
  yearsOfExperience: 12,
  ulbsWorkedWith: 'Pune MC',
  workDescription: 'x'.repeat(60),
  mobile: '9876543210',
  email: 'asha@example.com',
  consent: true,
  consentVersion: COP_CONSENT_VERSION,
  mobileVerificationToken: MOBILE_TOKEN,
  emailVerificationToken: EMAIL_TOKEN,
});

const mockUserModel = { exists: jest.fn(), create: jest.fn() };
const mockStateModel = { exists: jest.fn(), find: jest.fn() };
const mockRedis = {
  valueEquals: jest.fn(),
  claimAll: jest.fn(),
  restoreIfAbsent: jest.fn(),
  acquireLock: jest.fn(),
  releaseLock: jest.fn(),
};

/** Which duplicate check a userModel.exists query is: the email one or the mobile one. */
const isEmailQuery = (q: Record<string, unknown>) => JSON.stringify(q).includes('originalEmail');
const isMobileQuery = (q: Record<string, unknown>) => JSON.stringify(q).includes('censusCode');
/** Remaining TTLs (ms) claimAll reports for the mobile and email passes. */
const TTLS = [600_000, 900_000];

/** The Redis store holds these passes (key → token). */
const passesHeld = (held: Record<string, string>) =>
  mockRedis.valueEquals.mockImplementation((key: string, value: string) => Promise.resolve(held[key] === value));

/** The single document passed to userModel.create. */
const createdUser = () => (mockUserModel.create.mock.calls[0] as [Record<string, unknown>])[0];
const createdProfile = () => createdUser()['practitionerProfile'] as Record<string, unknown>;

describe('CopRegistrationService', () => {
  let service: CopRegistrationService;
  /** A fixed clock, so the time a restored pass has left is exact; tests advance it. */
  let now: number;

  afterEach(() => jest.restoreAllMocks());

  beforeEach(async () => {
    jest.clearAllMocks();
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CopRegistrationService,
        { provide: getModelToken(User.name), useValue: mockUserModel },
        { provide: getModelToken(State.name), useValue: mockStateModel },
        { provide: RedisService, useValue: mockRedis },
      ],
    }).compile();
    service = module.get(CopRegistrationService);

    mockRedis.claimAll.mockResolvedValue(TTLS);
    mockRedis.acquireLock.mockResolvedValue('lock-token');
    mockRedis.releaseLock.mockResolvedValue(undefined);
    mockRedis.restoreIfAbsent.mockResolvedValue(undefined);
    passesHeld({ [MOBILE_KEY]: MOBILE_TOKEN, [EMAIL_KEY]: EMAIL_TOKEN });
    mockUserModel.exists.mockResolvedValue(null);
    mockStateModel.exists.mockResolvedValue({ _id: STATE_ID });
    mockUserModel.create.mockResolvedValue({ _id: new Types.ObjectId() });
  });

  describe('register()', () => {
    it('claims both OTP passes with their tokens, then saves one PENDING PRACTITIONER user', async () => {
      const result = await service.register(baseDto());

      expect(result).toEqual({ message: 'Registration received', status: 'PENDING', email: 'asha@example.com' });
      expect(mockRedis.claimAll).toHaveBeenCalledWith([MOBILE_KEY, EMAIL_KEY], [MOBILE_TOKEN, EMAIL_TOKEN]);
      expect(mockRedis.claimAll.mock.invocationCallOrder[0]).toBeLessThan(
        mockUserModel.create.mock.invocationCallOrder[0],
      );
      expect(mockUserModel.create).toHaveBeenCalledTimes(1);
      expect(createdUser()).toMatchObject({
        name: 'Asha Rao',
        email: 'asha@example.com',
        mobile: '9876543210',
        role: Role.PRACTITIONER,
        status: 'PENDING',
        password: 'unusable-hash',
        isXVIFCProfileVerified: false,
      });
      expect(createdProfile()).toMatchObject({
        qualification: 'Chartered Accountant',
        icaiMembershipNo: '012345',
        qualificationOther: null,
        expertise: ['Audit', 'Budgeting'],
        consent: { accepted: true, version: COP_CONSENT_VERSION },
      });
      expect(String(createdProfile()['state'])).toBe(STATE_ID);
    });

    it('drops the ICAI number for a non-CA, and drops "Other" text unless the qualification is Other', async () => {
      await service.register({
        ...baseDto(),
        qualification: 'Consultant',
        icaiMembershipNo: '999999',
        qualificationOther: 'Tax advisor',
      });

      expect(createdProfile()).toMatchObject({ icaiMembershipNo: null, qualificationOther: null });
    });

    it('keeps the "Other" text when the qualification is Other', async () => {
      await service.register({ ...baseDto(), qualification: 'Other', qualificationOther: 'Tax advisor' });

      expect(createdProfile()).toMatchObject({ qualificationOther: 'Tax advisor', icaiMembershipNo: null });
    });

    it('refuses a wrong mobile token (someone else verified that number), naming the field', async () => {
      passesHeld({ [MOBILE_KEY]: 'c'.repeat(48), [EMAIL_KEY]: EMAIL_TOKEN });

      await expect(service.register(baseDto())).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONTACT_NOT_VERIFIED, data: { fields: ['mobile'] } },
      });
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
      expect(mockUserModel.create).not.toHaveBeenCalled();
    });

    it('refuses when neither pass exists, naming both fields', async () => {
      passesHeld({});

      await expect(service.register(baseDto())).rejects.toMatchObject({
        response: { data: { fields: ['mobile', 'email'] } },
      });
    });

    it('never reveals whether a contact is registered to a caller without valid tokens', async () => {
      passesHeld({}); // fake tokens
      mockUserModel.exists.mockResolvedValue({}); // both contacts belong to someone

      await expect(service.register(baseDto())).rejects.toMatchObject({
        status: 400,
        response: { code: COP_ERROR_CODES.CONTACT_NOT_VERIFIED },
      });
      expect(mockUserModel.exists).not.toHaveBeenCalled();
    });

    it('refuses the second of two concurrent submits: the passes can be claimed only once', async () => {
      mockRedis.claimAll.mockResolvedValueOnce(TTLS);

      await service.register(baseDto());
      passesHeld({}); // used up by the first request
      await expect(service.register(baseDto())).rejects.toBeInstanceOf(BadRequestException);
      expect(mockUserModel.create).toHaveBeenCalledTimes(1);
    });

    it('refuses when the tokens matched but another request claimed the passes first', async () => {
      mockRedis.claimAll.mockResolvedValue(null);

      await expect(service.register(baseDto())).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONTACT_NOT_VERIFIED, data: { fields: ['mobile', 'email'] } },
      });
      expect(mockUserModel.create).not.toHaveBeenCalled();
    });

    it('refuses a registration agreed to an older consent wording, before anything else', async () => {
      await expect(service.register({ ...baseDto(), consentVersion: '2020-01-01' })).rejects.toMatchObject({
        status: 400,
        response: { code: COP_ERROR_CODES.CONSENT_CHANGED, data: { fields: ['consent'] } },
      });
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
      expect(mockUserModel.create).not.toHaveBeenCalled();
    });

    it('saves the consent version the person agreed to', async () => {
      await service.register(baseDto());

      expect(createdProfile()).toMatchObject({ consent: { accepted: true, version: COP_CONSENT_VERSION } });
    });

    it('returns 400 for an unknown State without using up the passes', async () => {
      mockStateModel.exists.mockResolvedValue(null);

      await expect(service.register(baseDto())).rejects.toBeInstanceOf(BadRequestException);
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
      expect(mockUserModel.create).not.toHaveBeenCalled();
    });

    it('returns 409 when the mobile number belongs to a user in any field OTP login matches', async () => {
      mockUserModel.exists.mockImplementation((q: Record<string, unknown>) =>
        Promise.resolve(isMobileQuery(q) ? {} : null),
      );

      await expect(service.register(baseDto())).rejects.toBeInstanceOf(ConflictException);
      expect(mockUserModel.exists).toHaveBeenCalledWith({
        $or: [
          { mobile: '9876543210' },
          {
            isDeleted: { $ne: true },
            $or: [
              { censusCode: '9876543210' },
              { sbCode: '9876543210' },
              { accountantConatactNumber: '9876543210' },
              { commissionerConatactNumber: '9876543210' },
              { departmentContactNumber: '9876543210' },
            ],
          },
        ],
      });
      expect(mockUserModel.create).not.toHaveBeenCalled();
    });

    it('returns 409 when the email belongs to a user who is not deleted', async () => {
      mockUserModel.exists.mockImplementation((q: Record<string, unknown>) =>
        Promise.resolve(isEmailQuery(q) ? {} : null),
      );

      await expect(service.register(baseDto())).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONTACT_TAKEN, data: { fields: ['email'] } },
      });
      const emailQuery = (mockUserModel.exists.mock.calls as [Record<string, unknown>][])
        .map(([q]) => q)
        .find(isEmailQuery)!;
      const [active, deleted] = emailQuery['$or'] as { email?: RegExp; originalEmail?: RegExp; isDeleted: unknown }[];
      // Matched ignoring case, so an older record stored as 'Asha@Example.COM' still counts.
      expect(active.email!.test('Asha@Example.COM')).toBe(true);
      expect(active.email!.test('xasha@example.com')).toBe(false);
      expect(active.isDeleted).toEqual({ $ne: true });
      // A soft-deleted user's real email (kept for reactivation) counts too.
      expect(deleted.originalEmail!.test('ASHA@example.com')).toBe(true);
      expect(deleted.isDeleted).toBe(true);
    });

    it('reports a taken contact before using up any pass', async () => {
      mockUserModel.exists.mockImplementation((q: Record<string, unknown>) =>
        Promise.resolve(isEmailQuery(q) ? {} : null),
      );

      await expect(service.register(baseDto())).rejects.toBeInstanceOf(ConflictException);
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
    });

    it('on a race for the mobile number (duplicate key), returns 409 and gives the email its pass back', async () => {
      mockUserModel.create.mockRejectedValue(
        Object.assign(new Error('E11000'), { code: 11000, keyPattern: { mobile: 1 } }),
      );

      await expect(service.register(baseDto())).rejects.toMatchObject({ response: { data: { fields: ['mobile'] } } });
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledTimes(1);
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledWith(EMAIL_KEY, EMAIL_TOKEN, TTLS[1]);
    });

    it('on a race for the email (practitioner email index), names the email and gives the mobile its pass back', async () => {
      mockUserModel.create.mockRejectedValue(
        Object.assign(new Error('E11000'), { code: 11000, keyPattern: { email: 1 } }),
      );

      await expect(service.register(baseDto())).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONTACT_TAKEN, data: { fields: ['email'] } },
      });
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledTimes(1);
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledWith(MOBILE_KEY, MOBILE_TOKEN, TTLS[0]);
    });

    it('gives both passes back, for only the time they still have, when saving fails for another reason', async () => {
      // The save takes 5 s before failing: each pass comes back with 5 s less, never extended.
      mockUserModel.create.mockImplementation(() => {
        now += 5000;
        return Promise.reject(new Error('database down'));
      });

      await expect(service.register(baseDto())).rejects.toThrow('database down');
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledWith(MOBILE_KEY, MOBILE_TOKEN, TTLS[0] - 5000);
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledWith(EMAIL_KEY, EMAIL_TOKEN, TTLS[1] - 5000);
    });

    it('does not restore a pass whose time ran out during the save', async () => {
      mockRedis.claimAll.mockResolvedValue([3000, 900_000]);
      mockUserModel.create.mockImplementation(() => {
        now += 5000;
        return Promise.reject(new Error('database down'));
      });

      await expect(service.register(baseDto())).rejects.toThrow('database down');
      // The mobile pass ran out during the save: it is not restored (and never with -1, which means no expiry).
      expect(mockRedis.restoreIfAbsent).not.toHaveBeenCalledWith(MOBILE_KEY, MOBILE_TOKEN, expect.anything());
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledWith(EMAIL_KEY, EMAIL_TOKEN, 900_000 - 5000);
    });

    it('keeps the real save error when giving the passes back also fails', async () => {
      mockUserModel.create.mockRejectedValue(new Error('mongo timeout'));
      mockRedis.restoreIfAbsent.mockRejectedValue(new Error('ECONNRESET'));

      await expect(service.register(baseDto())).rejects.toThrow('mongo timeout');
    });

    it('keeps the 409 on a duplicate key when giving the other pass back fails', async () => {
      mockUserModel.create.mockRejectedValue(
        Object.assign(new Error('E11000'), { code: 11000, keyPattern: { mobile: 1 } }),
      );
      mockRedis.restoreIfAbsent.mockRejectedValue(new Error('ECONNRESET'));

      await expect(service.register(baseDto())).rejects.toBeInstanceOf(ConflictException);
    });

    it('lets only one registration per email run at a time', async () => {
      mockRedis.acquireLock.mockResolvedValue(null); // another submit for this email holds the lock

      await expect(service.register(baseDto())).rejects.toMatchObject({
        status: 409,
        response: { code: COP_ERROR_CODES.REGISTRATION_IN_PROGRESS, data: { fields: ['email'] } },
      });
      expect(mockRedis.acquireLock).toHaveBeenCalledWith('cop:register-lock:asha@example.com', 30_000);
      expect(mockUserModel.exists).not.toHaveBeenCalled();
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
    });

    it('takes the email lock only after the tokens check out', async () => {
      passesHeld({});

      await expect(service.register(baseDto())).rejects.toBeInstanceOf(BadRequestException);
      expect(mockRedis.acquireLock).not.toHaveBeenCalled();
    });

    it('releases the email lock after a successful save', async () => {
      await service.register(baseDto());

      expect(mockRedis.releaseLock).toHaveBeenCalledWith('cop:register-lock:asha@example.com', 'lock-token');
    });

    it('releases the email lock when the save fails', async () => {
      mockUserModel.create.mockRejectedValue(new Error('database down'));

      await expect(service.register(baseDto())).rejects.toThrow('database down');
      expect(mockRedis.releaseLock).toHaveBeenCalledWith('cop:register-lock:asha@example.com', 'lock-token');
    });
  });

  describe('checkAvailability()', () => {
    it('answers for a contact sent with its verification token, without using up the pass', async () => {
      mockUserModel.exists.mockResolvedValue({});

      await expect(
        service.checkAvailability({ mobile: '9876543210', mobileVerificationToken: MOBILE_TOKEN }),
      ).resolves.toEqual({ mobile: { available: false } });
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
    });

    it('refuses to answer for a contact without a valid token, so others cannot be probed', async () => {
      await expect(
        service.checkAvailability({ email: 'someone@gov.in', emailVerificationToken: EMAIL_TOKEN }),
      ).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONTACT_NOT_VERIFIED, data: { fields: ['email'] } },
      });
      expect(mockUserModel.exists).not.toHaveBeenCalled();
    });

    it('needs at least one contact', async () => {
      await expect(service.checkAvailability({})).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('getOptions()', () => {
    it('lists active States (UTs included) sorted by name, with the option lists and consent', async () => {
      const chain = { select: jest.fn(), sort: jest.fn(), lean: jest.fn(), exec: jest.fn() };
      chain.select.mockReturnValue(chain);
      chain.sort.mockReturnValue(chain);
      chain.lean.mockReturnValue(chain);
      chain.exec.mockResolvedValue([{ name: 'Delhi', isUT: true }]);
      mockStateModel.find.mockReturnValue(chain);

      const result = await service.getOptions();

      expect(mockStateModel.find).toHaveBeenCalledWith({ isActive: { $ne: false } });
      expect(chain.sort).toHaveBeenCalledWith({ name: 1 });
      expect(result.states).toEqual([{ name: 'Delhi', isUT: true }]);
      expect(result.qualifications).toContain('Chartered Accountant');
      expect(result.expertise).toHaveLength(8);
      expect(result.consent.version).toBe(COP_CONSENT_VERSION);
    });
  });
});
