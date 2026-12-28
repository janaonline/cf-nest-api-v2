jest.mock('bcrypt', () => ({ hash: jest.fn().mockResolvedValue('unusable-hash') }));

import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getModelToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Types } from 'mongoose';
import { S3Service } from 'src/core/s3/s3.service';
import { RedisService } from 'src/core/services/redis/redis.service';
import { Role } from 'src/module/auth/enum/role.enum';
import { State } from 'src/schemas/state.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { User } from 'src/schemas/user/user.schema';
import { CopCitiesService } from './cop-cities.service';
import { CopEmailsService } from './cop-emails.service';
import { buildProfileLinkToken, parseProfileLinkToken } from './cop-profile-link.util';
import { COP_CONSENT_VERSION, COP_ERROR_CODES } from './cop-registration.constants';
import { CopRegistrationService } from './cop-registration.service';
import { CompleteProfileDto, WorkBlockDto } from './dto/complete-profile.dto';
import { RegisterCopDto } from './dto/register-cop.dto';

const SECRET = 'test-secret';
const STATE_ID = new Types.ObjectId().toString();
const OTHER_STATE_ID = new Types.ObjectId().toString();
const ULB_ID = new Types.ObjectId().toString();
const USER_ID = new Types.ObjectId();
const NONCE = 'a'.repeat(32);
const TOKEN = buildProfileLinkToken(SECRET, USER_ID.toHexString(), NONCE);
const MOBILE_TOKEN = 'b'.repeat(48);
const EMAIL_TOKEN = 'c'.repeat(48);
const MOBILE_KEY = 'otp:verified:mobile-verify:9876543210';
const EMAIL_KEY = 'otp:verified:email-verify:asha@example.com';
const HOUR = 60 * 60 * 1000;

const step1 = (over: Partial<RegisterCopDto> = {}): RegisterCopDto => ({
  name: 'Asha Rao',
  qualification: 'Chartered Accountant',
  icaiMembershipNo: '012345',
  firm: 'Rao & Co',
  stateId: STATE_ID,
  city: 'Pune',
  expertise: ['Municipal Accounts'],
  yearsOfExperience: 12,
  ulbYearsOfExperience: 4,
  mobile: '9876543210',
  email: 'asha@example.com',
  displayConsent: true,
  storeConsent: true,
  consentVersion: COP_CONSENT_VERSION,
  mobileVerificationToken: MOBILE_TOKEN,
  emailVerificationToken: EMAIL_TOKEN,
  ...over,
});

const block = (over: Partial<WorkBlockDto> = {}): WorkBlockDto =>
  Object.assign(new WorkBlockDto(), {
    slot: 'STATE_1',
    stateIds: [STATE_ID],
    ulbIds: [ULB_ID],
    areas: ['Municipal Budgeting'],
    description: 'Prepared the budget.',
    ...over,
  });

const profile = (over: Partial<CompleteProfileDto> = {}): CompleteProfileDto =>
  Object.assign(new CompleteProfileDto(), { token: TOKEN, workBlocks: [block()], ...over });

/** A chainable query whose exec() resolves to `result`. */
const query = (result: unknown) => {
  const q: Record<string, jest.Mock> = {};
  for (const m of ['select', 'lean', 'limit', 'sort']) q[m] = jest.fn(() => q);
  q.exec = jest.fn().mockResolvedValue(result);
  return q;
};

const mockUserModel = {
  exists: jest.fn(),
  create: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
  find: jest.fn(),
};
const mockStateModel = { exists: jest.fn(), find: jest.fn(), countDocuments: jest.fn() };
const mockUlbModel = { find: jest.fn(), countDocuments: jest.fn() };
const mockRedis = {
  valueEquals: jest.fn(),
  claimAll: jest.fn(),
  restoreIfAbsent: jest.fn(),
  acquireLock: jest.fn(),
  releaseLock: jest.fn(),
};
const mockConfig = { get: jest.fn((k: string) => (k === 'JWT_SECRET' ? SECRET : undefined)) };
const mockS3 = { uploadPrivate: jest.fn(), deleteObject: jest.fn() };
const mockCities = { citiesOf: jest.fn(), isCityOf: jest.fn() };
const mockEmails = { sendCompleteProfile: jest.fn(), sendApplicationReceived: jest.fn() };

const passesHeld = (held: Record<string, string>) =>
  mockRedis.valueEquals.mockImplementation((key: string, value: string) => Promise.resolve(held[key] === value));

/** A link holder whose link is good. */
const holder = (over: Record<string, unknown> = {}) => ({
  _id: USER_ID,
  name: 'Asha Rao',
  email: 'asha@example.com',
  practitionerProfile: { profileLinkExpiresAt: new Date(Date.now() + 24 * HOUR) },
  ...over,
});

describe('CopRegistrationService', () => {
  let service: CopRegistrationService;

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CopRegistrationService,
        { provide: getModelToken(User.name), useValue: mockUserModel },
        { provide: getModelToken(State.name), useValue: mockStateModel },
        { provide: getModelToken(Ulb.name), useValue: mockUlbModel },
        { provide: RedisService, useValue: mockRedis },
        { provide: ConfigService, useValue: mockConfig },
        { provide: S3Service, useValue: mockS3 },
        { provide: CopCitiesService, useValue: mockCities },
        { provide: CopEmailsService, useValue: mockEmails },
      ],
    }).compile();
    service = module.get(CopRegistrationService);

    mockStateModel.exists.mockResolvedValue({ _id: STATE_ID });
    mockStateModel.countDocuments.mockImplementation((q: { _id: { $in: unknown[] } }) =>
      Promise.resolve(q._id.$in.length),
    );
    mockCities.isCityOf.mockResolvedValue(true);
    passesHeld({ [MOBILE_KEY]: MOBILE_TOKEN, [EMAIL_KEY]: EMAIL_TOKEN });
    mockRedis.claimAll.mockResolvedValue([600_000, 900_000]);
    mockRedis.acquireLock.mockResolvedValue('lock-token');
    mockRedis.releaseLock.mockResolvedValue(undefined);
    mockRedis.restoreIfAbsent.mockResolvedValue(undefined);
    mockUserModel.exists.mockResolvedValue(null);
    mockUserModel.create.mockResolvedValue({});
    mockUserModel.updateOne.mockReturnValue(query({ matchedCount: 1, modifiedCount: 1 }));
    mockUlbModel.countDocuments.mockImplementation((q: { _id: { $in: unknown[] } }) =>
      Promise.resolve(q._id.$in.length),
    );
    mockEmails.sendCompleteProfile.mockResolvedValue(undefined);
    mockEmails.sendApplicationReceived.mockResolvedValue(undefined);
    mockS3.uploadPrivate.mockImplementation((key: string) => Promise.resolve(key));
    mockS3.deleteObject.mockResolvedValue(undefined);
  });

  // ─── Step 1 ────────────────────────────────────────────────────────────────

  describe('register() checks before anything else', () => {
    it('refuses an older consent wording', async () => {
      await expect(service.register(step1({ consentVersion: '2020-01-01' }))).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONSENT_CHANGED },
      });
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
    });

    it('refuses a city that is not in the chosen State, without using the OTP passes', async () => {
      mockCities.isCityOf.mockResolvedValue(false);

      await expect(service.register(step1({ city: 'Bangalore' }))).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.INVALID_CITY, data: { fields: ['city'] } },
      });
      expect(mockCities.isCityOf).toHaveBeenCalledWith(STATE_ID, 'Bangalore');
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
    });

    it('refuses more years with ULBs than in total', async () => {
      await expect(service.register(step1({ yearsOfExperience: 3, ulbYearsOfExperience: 4 }))).rejects.toMatchObject({
        response: { data: { fields: ['ulbYearsOfExperience'] } },
      });
    });

    it('refuses without both OTP passes, before looking anything up', async () => {
      passesHeld({});

      await expect(service.register(step1())).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONTACT_NOT_VERIFIED, data: { fields: ['mobile', 'email'] } },
      });
      expect(mockUserModel.exists).not.toHaveBeenCalled();
      expect(mockUserModel.create).not.toHaveBeenCalled();
    });
  });

  describe('register(): every valid Step 1 creates the practitioner', () => {
    it('saves a PRACTITIONER at Step 1 (status NA, not in the review queue) and returns a link token', async () => {
      const result = await service.register(step1());

      expect(result).toMatchObject({ email: 'asha@example.com', name: 'Asha Rao' });
      expect(result).not.toHaveProperty('result');
      const doc = (mockUserModel.create.mock.calls[0] as [Record<string, unknown>])[0];
      expect(doc).toMatchObject({ role: Role.PRACTITIONER, status: 'NA', mobile: '9876543210' });
      const p = doc.practitionerProfile as Record<string, unknown>;
      expect(p).toMatchObject({ stage: 'REGISTERED', profileLinkEmailSentAt: null, city: 'Pune' });
      expect(p).not.toHaveProperty('name');
      const token = (result as { profileToken: string }).profileToken;
      expect(parseProfileLinkToken(SECRET, token)).toEqual({
        userId: (doc._id as Types.ObjectId).toHexString(),
        nonce: p.profileLinkNonce,
      });
      // No email yet: email 2 waits for "Do this later" or the one-hour job.
      expect(mockEmails.sendCompleteProfile).not.toHaveBeenCalled();
    });

    it('has no experience check: 0 years still creates the practitioner, with the years saved for MoHUA', async () => {
      const result = await service.register(step1({ yearsOfExperience: 0, ulbYearsOfExperience: 0 }));

      expect(result.profileToken).toEqual(expect.any(String));
      const doc = (mockUserModel.create.mock.calls[0] as [Record<string, unknown>])[0];
      expect(doc).toMatchObject({ role: Role.PRACTITIONER, status: 'NA' });
      expect(doc.practitionerProfile).toMatchObject({ yearsOfExperience: 0, ulbYearsOfExperience: 0 });
      expect(mockEmails.sendCompleteProfile).not.toHaveBeenCalled();
      expect(mockEmails.sendApplicationReceived).not.toHaveBeenCalled();
    });

    it('saves the two consents as separate answers, with the wording version', async () => {
      await service.register(step1());

      const p = (mockUserModel.create.mock.calls[0] as [{ practitionerProfile: Record<string, unknown> }])[0]
        .practitionerProfile;
      expect(p.displayConsent).toMatchObject({ accepted: true, version: COP_CONSENT_VERSION });
      expect(p.storeConsent).toMatchObject({ accepted: true, version: COP_CONSENT_VERSION });
      expect(p.displayConsent).not.toBe(p.storeConsent);
    });

    it.each([
      [
        'Public Finance Consultant',
        { qualificationDetail: 'MBA', institution: 'IIM' },
        { qualificationDetail: 'MBA', institution: 'IIM' },
      ],
      [
        'Retired Government Officer',
        { qualificationDetail: 'Joint Secretary', institution: 'x' },
        { qualificationDetail: 'Joint Secretary', institution: null },
      ],
      [
        'Cost Accountant',
        { qualificationDetail: 'left over', institution: 'left over' },
        { qualificationDetail: null, institution: null },
      ],
    ])('keeps only the follow-up answers that %s asks for', async (qualification, answers, saved) => {
      await service.register(step1({ qualification, icaiMembershipNo: undefined, ...answers }));

      const p = (mockUserModel.create.mock.calls[0] as [{ practitionerProfile: Record<string, unknown> }])[0]
        .practitionerProfile;
      expect(p).toMatchObject({ ...saved, icaiMembershipNo: null });
    });

    it('keeps the "Other" expertise text only when Other is ticked', async () => {
      await service.register(step1({ expertise: ['GIS mapping'], expertiseOther: 'left over' }));
      const p = (mockUserModel.create.mock.calls[0] as [{ practitionerProfile: Record<string, unknown> }])[0]
        .practitionerProfile;
      expect(p.expertiseOther).toBeNull();
    });

    it('offers the link again instead of a second registration when Step 2 is still to do', async () => {
      mockUserModel.exists.mockImplementationOnce(() => Promise.resolve({ _id: USER_ID }));

      await expect(service.register(step1())).rejects.toMatchObject({
        status: 409,
        response: { code: COP_ERROR_CODES.PROFILE_INCOMPLETE },
      });
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
      expect(mockUserModel.create).not.toHaveBeenCalled();
      // Only when BOTH contacts are that person's: "Email me the link again" needs both to match.
      const [incompleteFilter] = mockUserModel.exists.mock.calls[0] as [Record<string, unknown>];
      expect(incompleteFilter).toMatchObject({ 'practitionerProfile.stage': 'REGISTERED', mobile: '9876543210' });
      expect(incompleteFilter.email).toBeDefined();
      expect(incompleteFilter).not.toHaveProperty('$or');
    });

    it('refuses a contact that belongs to another account (409), without using the passes', async () => {
      mockUserModel.exists.mockImplementation((q: Record<string, unknown>) =>
        Promise.resolve(JSON.stringify(q).includes('originalEmail') ? {} : null),
      );

      await expect(service.register(step1())).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONTACT_TAKEN, data: { fields: ['email'] } },
      });
      expect(mockRedis.claimAll).not.toHaveBeenCalled();
    });

    it('lets only one registration per email run at a time', async () => {
      mockRedis.acquireLock.mockResolvedValue(null);

      await expect(service.register(step1())).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.REGISTRATION_IN_PROGRESS },
      });
      expect(mockUserModel.create).not.toHaveBeenCalled();
    });

    it('on a race for the email (duplicate key) names it and gives the mobile pass back', async () => {
      mockUserModel.create.mockRejectedValue(
        Object.assign(new Error('E11000'), { code: 11000, keyPattern: { email: 1 } }),
      );

      await expect(service.register(step1())).rejects.toBeInstanceOf(ConflictException);
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledTimes(1);
      expect(mockRedis.restoreIfAbsent).toHaveBeenCalledWith(MOBILE_KEY, MOBILE_TOKEN, expect.any(Number));
      expect(mockRedis.releaseLock).toHaveBeenCalled();
    });
  });

  // ─── The emailed link ──────────────────────────────────────────────────────

  describe('the "Complete your profile" link', () => {
    it('greets the person the link belongs to', async () => {
      mockUserModel.findOne.mockReturnValue(query(holder()));

      await expect(service.getProfileByToken(TOKEN)).resolves.toEqual({ name: 'Asha Rao', email: 'asha@example.com' });
      expect(mockUserModel.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: USER_ID,
          'practitionerProfile.stage': 'REGISTERED',
          'practitionerProfile.profileLinkNonce': NONCE,
        }),
      );
    });

    it('refuses a forged link without looking anything up', async () => {
      const forged = buildProfileLinkToken('other-secret', USER_ID.toHexString(), NONCE);

      await expect(service.getProfileByToken(forged)).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.LINK_INVALID },
      });
      expect(mockUserModel.findOne).not.toHaveBeenCalled();
    });

    it('refuses a used or replaced link (no Step 1 practitioner holds that nonce)', async () => {
      mockUserModel.findOne.mockReturnValue(query(null));

      await expect(service.getProfileByToken(TOKEN)).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.LINK_INVALID },
      });
    });

    it('refuses an expired link', async () => {
      mockUserModel.findOne.mockReturnValue(
        query(holder({ practitionerProfile: { profileLinkExpiresAt: new Date(Date.now() - 1000) } })),
      );

      await expect(service.getProfileByToken(TOKEN)).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.LINK_EXPIRED },
      });
    });
  });

  describe('email 2 goes out once', () => {
    const claimed = { name: 'Asha Rao', email: 'asha@example.com', practitionerProfile: { profileLinkNonce: NONCE } };

    it('"Do this later" claims the send and emails a link that opens Step 2 for this person', async () => {
      mockUserModel.findOne.mockReturnValue(query(holder()));
      mockUserModel.findOneAndUpdate.mockReturnValue(query(claimed));

      await expect(service.sendLinkLater(TOKEN)).resolves.toEqual({ email: 'asha@example.com' });

      const [filter] = mockUserModel.findOneAndUpdate.mock.calls[0] as [Record<string, unknown>];
      expect(filter).toMatchObject({ 'practitionerProfile.profileLinkEmailSentAt': null });
      expect(mockEmails.sendCompleteProfile).toHaveBeenCalledWith('asha@example.com', 'Asha Rao', TOKEN);
    });

    it('sends nothing when it was already sent (the claim finds nothing)', async () => {
      mockUserModel.findOneAndUpdate.mockReturnValue(query(null));

      await expect(service.sendProfileLinkOnce(USER_ID)).resolves.toBe('NOT_DUE');
      expect(mockEmails.sendCompleteProfile).not.toHaveBeenCalled();
    });

    it('undoes the claim when the email cannot be queued, so the job tries again', async () => {
      mockUserModel.findOneAndUpdate.mockReturnValue(query(claimed));
      mockEmails.sendCompleteProfile.mockRejectedValue(new Error('queue down'));

      await expect(service.sendProfileLinkOnce(USER_ID)).resolves.toBe('FAILED');
      expect(mockUserModel.updateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: USER_ID }), {
        $set: { 'practitionerProfile.profileLinkEmailSentAt': null },
      });
    });

    it('"Do this later" answers 503 when the email could not be queued (not a false "sent")', async () => {
      mockUserModel.findOne.mockReturnValue(query(holder()));
      mockUserModel.findOneAndUpdate.mockReturnValue(query(claimed));
      mockEmails.sendCompleteProfile.mockRejectedValue(new Error('queue down'));

      await expect(service.sendLinkLater(TOKEN)).rejects.toMatchObject({ status: 503 });
    });

    it('"Do this later" a second time still says it was sent (the link went out before)', async () => {
      mockUserModel.findOne.mockReturnValue(query(holder()));
      mockUserModel.findOneAndUpdate.mockReturnValue(query(null));

      await expect(service.sendLinkLater(TOKEN)).resolves.toEqual({ email: 'asha@example.com' });
    });

    it('a failed undo is logged, not thrown, so the job goes on with its batch', async () => {
      mockUserModel.find.mockReturnValue(query([{ _id: USER_ID }, { _id: new Types.ObjectId() }]));
      mockUserModel.findOneAndUpdate.mockReturnValue(query(claimed));
      mockEmails.sendCompleteProfile.mockRejectedValueOnce(new Error('queue down')).mockResolvedValue(undefined);
      mockUserModel.updateOne.mockReturnValueOnce({ exec: jest.fn().mockRejectedValue(new Error('db down')) });

      await expect(service.sendOverdueProfileLinks()).resolves.toBe(1);
      expect(mockEmails.sendCompleteProfile).toHaveBeenCalledTimes(2);
    });

    it('the one-hour job picks only Step 1 practitioners registered an hour ago with email 2 not sent', async () => {
      const now = new Date('2026-12-24T10:00:00Z');
      mockUserModel.find.mockReturnValue(query([{ _id: USER_ID }]));
      mockUserModel.findOneAndUpdate.mockReturnValue(query(claimed));

      await expect(service.sendOverdueProfileLinks(now)).resolves.toBe(1);

      const [filter] = mockUserModel.find.mock.calls[0] as [Record<string, unknown>];
      expect(filter).toMatchObject({
        role: Role.PRACTITIONER,
        'practitionerProfile.stage': 'REGISTERED',
        'practitionerProfile.profileLinkEmailSentAt': null,
        'practitionerProfile.registeredAt': { $lte: new Date(now.getTime() - HOUR) },
      });
    });
  });

  describe('"Email me the link again"', () => {
    const dto = {
      mobile: '9876543210',
      email: 'asha@example.com',
      mobileVerificationToken: MOBILE_TOKEN,
      emailVerificationToken: EMAIL_TOKEN,
    };

    it('needs both OTP passes', async () => {
      passesHeld({});
      await expect(service.resendProfileLink(dto)).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.CONTACT_NOT_VERIFIED },
      });
    });

    it('404s when no Step 1 practitioner has these contacts', async () => {
      mockUserModel.findOne.mockReturnValue(query(null));
      await expect(service.resendProfileLink(dto)).rejects.toMatchObject({ status: 404 });
    });

    it('asks to wait a minute between requests', async () => {
      mockUserModel.findOne.mockReturnValue(query({ _id: USER_ID, name: 'Asha Rao', email: 'asha@example.com' }));
      mockRedis.acquireLock.mockResolvedValue(null);
      await expect(service.resendProfileLink(dto)).rejects.toMatchObject({ status: 429 });
      expect(mockEmails.sendCompleteProfile).not.toHaveBeenCalled();
    });

    it('issues a new link (earlier ones stop working) and stops the job sending another', async () => {
      mockUserModel.findOne.mockReturnValue(query({ _id: USER_ID, name: 'Asha Rao', email: 'asha@example.com' }));

      await expect(service.resendProfileLink(dto)).resolves.toEqual({ email: 'asha@example.com' });

      const [, rotate] = mockUserModel.updateOne.mock.calls[0] as [unknown, { $set: Record<string, unknown> }];
      const newNonce = rotate.$set['practitionerProfile.profileLinkNonce'] as string;
      expect(newNonce).toMatch(/^[0-9a-f]{32}$/);
      expect(newNonce).not.toBe(NONCE);
      expect(mockUserModel.updateOne).toHaveBeenCalledWith(
        { _id: USER_ID, 'practitionerProfile.profileLinkEmailSentAt': null },
        expect.anything(),
      );
      const sentToken = (mockEmails.sendCompleteProfile.mock.calls[0] as string[])[2];
      expect(parseProfileLinkToken(SECRET, sentToken)).toEqual({ userId: USER_ID.toHexString(), nonce: newNonce });
    });

    it('sends nothing when Step 2 was saved in the meantime (the new link matched no one)', async () => {
      mockUserModel.findOne.mockReturnValue(query({ _id: USER_ID, name: 'Asha Rao', email: 'asha@example.com' }));
      mockUserModel.updateOne.mockReturnValueOnce(query({ matchedCount: 0, modifiedCount: 0 }));

      await expect(service.resendProfileLink(dto)).rejects.toMatchObject({ status: 404 });
      expect(mockEmails.sendCompleteProfile).not.toHaveBeenCalled();
    });

    it('puts the earlier link back and lets the job send it when the email cannot be queued', async () => {
      const oldExpiry = new Date(Date.now() + 24 * HOUR);
      mockUserModel.findOne.mockReturnValue(
        query({
          _id: USER_ID,
          name: 'Asha Rao',
          email: 'asha@example.com',
          practitionerProfile: { profileLinkNonce: NONCE, profileLinkExpiresAt: oldExpiry },
        }),
      );
      mockEmails.sendCompleteProfile.mockRejectedValue(new Error('queue down'));

      await expect(service.resendProfileLink(dto)).rejects.toMatchObject({ status: 503 });

      const calls = mockUserModel.updateOne.mock.calls as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
      ][];
      const newNonce = calls[0][1].$set['practitionerProfile.profileLinkNonce'];
      const restore = calls.find(([f]) => f['practitionerProfile.profileLinkNonce'] === newNonce);
      expect(restore?.[1].$set).toEqual({
        'practitionerProfile.profileLinkNonce': NONCE,
        'practitionerProfile.profileLinkExpiresAt': oldExpiry,
      });
      const reopen = calls.find(([f]) => f['practitionerProfile.profileLinkEmailSentAt'] instanceof Date);
      expect(reopen?.[1].$set).toEqual({ 'practitionerProfile.profileLinkEmailSentAt': null });
    });
  });

  // ─── Step 2 ────────────────────────────────────────────────────────────────

  describe('completeProfile()', () => {
    beforeEach(() => {
      mockUserModel.findOne.mockReturnValue(query(holder()));
      mockUserModel.findOneAndUpdate.mockReturnValue(query({ _id: USER_ID }));
    });

    const fields = async (dto: CompleteProfileDto) => {
      try {
        await service.completeProfile(dto);
      } catch (err) {
        return ((err as BadRequestException).getResponse() as { data?: { fields: string[] } }).data?.fields;
      }
      return [];
    };

    it('saves Step 2, moves the person into the review queue, uses the link up and sends email 3', async () => {
      await expect(service.completeProfile(profile({ linkedin: 'https://linkedin.com/in/asha' }))).resolves.toEqual({
        email: 'asha@example.com',
        replyDays: 15,
      });

      const [filter, update] = mockUserModel.findOneAndUpdate.mock.calls[0] as [
        Record<string, unknown>,
        { $set: Record<string, unknown> },
      ];
      expect(filter).toMatchObject({
        'practitionerProfile.profileLinkNonce': NONCE,
      });
      expect(filter['practitionerProfile.profileLinkExpiresAt']).toEqual({ $gt: expect.any(Date) as unknown });
      expect(update.$set).toMatchObject({
        status: 'PENDING',
        'practitionerProfile.stage': 'SUBMITTED',
        'practitionerProfile.profileLinkNonce': null,
        'practitionerProfile.linkedin': 'https://linkedin.com/in/asha',
      });
      expect(update.$set['practitionerProfile.workBlocks']).toEqual([
        expect.objectContaining({ slot: 'STATE_1', description: 'Prepared the budget.', areasOther: null }),
      ]);
      expect(mockEmails.sendApplicationReceived).toHaveBeenCalledWith('asha@example.com', 'Asha Rao');
    });

    it('requires State 1 in full', async () => {
      expect(await fields(profile({ workBlocks: [] }))).toEqual([
        'workBlocks.STATE_1.stateIds',
        'workBlocks.STATE_1.ulbIds',
        'workBlocks.STATE_1.areas',
        'workBlocks.STATE_1.description',
      ]);
    });

    it('skips a blank optional block and checks a partly filled one', async () => {
      const blank = block({ slot: 'STATE_2', stateIds: [], ulbIds: [], areas: [], description: '' });
      expect(await fields(profile({ workBlocks: [block(), blank] }))).toEqual([]);

      const partial = block({ slot: 'STATE_2', stateIds: [OTHER_STATE_ID], ulbIds: [], areas: [], description: '' });
      expect(await fields(profile({ workBlocks: [block(), partial] }))).toEqual([
        'workBlocks.STATE_2.ulbIds',
        'workBlocks.STATE_2.areas',
        'workBlocks.STATE_2.description',
      ]);
    });

    it('takes one State in a State block and several in Others', async () => {
      const twoStates = block({ stateIds: [STATE_ID, OTHER_STATE_ID] });
      expect(await fields(profile({ workBlocks: [twoStates] }))).toEqual(['workBlocks.STATE_1.stateIds']);

      const others = block({ slot: 'OTHERS', stateIds: [STATE_ID, OTHER_STATE_ID] });
      expect(await fields(profile({ workBlocks: [block(), others] }))).toEqual([]);
    });

    it('needs the "Other" text when Other is ticked', async () => {
      const other = block({ areas: ['Other'], areasOther: '' });
      expect(await fields(profile({ workBlocks: [other] }))).toEqual(['workBlocks.STATE_1.areasOther']);
    });

    it("refuses a ULB that is not in the block's State", async () => {
      mockUlbModel.countDocuments.mockResolvedValue(0);
      expect(await fields(profile())).toEqual(['workBlocks.STATE_1.ulbIds']);
    });

    it('stores a real PDF privately under the person, and refuses anything else', async () => {
      const pdf = { buffer: Buffer.from('%PDF-1.7 ...'), size: 1000, originalname: 'cv.pdf' };
      await service.completeProfile(profile(), pdf);
      const [key] = mockS3.uploadPrivate.mock.calls[0] as [string];
      expect(key).toMatch(new RegExp(`^cop-registration/cv/${USER_ID.toHexString()}/[0-9a-f-]+\\.pdf$`));

      const fake = { buffer: Buffer.from('MZ not a pdf'), size: 10, originalname: 'cv.pdf' };
      await expect(service.completeProfile(profile(), fake)).rejects.toMatchObject({
        response: { data: { fields: ['cv'] } },
      });
    });

    it('refuses when the link was used in the meantime (nothing saved)', async () => {
      mockUserModel.findOneAndUpdate.mockReturnValue(query(null));

      await expect(service.completeProfile(profile())).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.LINK_INVALID },
      });
      expect(mockEmails.sendApplicationReceived).not.toHaveBeenCalled();
    });

    it('deletes the uploaded CV when the save loses (another submission, a new link or expiry)', async () => {
      mockUserModel.findOneAndUpdate.mockReturnValue(query(null));
      const pdf = { buffer: Buffer.from('%PDF-1.7 ...'), size: 1000, originalname: 'cv.pdf' };

      await expect(service.completeProfile(profile(), pdf)).rejects.toMatchObject({
        response: { code: COP_ERROR_CODES.LINK_INVALID },
      });
      const [key] = mockS3.uploadPrivate.mock.calls[0] as [string];
      expect(mockS3.deleteObject).toHaveBeenCalledWith(key);
    });

    it('keeps the CV of a submission that was saved', async () => {
      const pdf = { buffer: Buffer.from('%PDF-1.7 ...'), size: 1000, originalname: 'cv.pdf' };
      await service.completeProfile(profile(), pdf);
      expect(mockS3.deleteObject).not.toHaveBeenCalled();
    });
  });

  describe('parseCompleteProfile()', () => {
    it('refuses data that is not JSON', async () => {
      await expect(service.parseCompleteProfile('{oops')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses unknown fields and wrong types, like the global validation', async () => {
      await expect(
        service.parseCompleteProfile(JSON.stringify({ token: TOKEN, workBlocks: [], extra: 1 })),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.parseCompleteProfile(JSON.stringify({ token: TOKEN, workBlocks: [{ slot: 'STATE_9' }] })),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts a valid body', async () => {
      const dto = await service.parseCompleteProfile(
        JSON.stringify({
          token: TOKEN,
          workBlocks: [
            { slot: 'STATE_1', stateIds: [STATE_ID], ulbIds: [ULB_ID], areas: ['GIS mapping'], description: 'x' },
          ],
        }),
      );
      expect(dto.workBlocks[0]).toBeInstanceOf(WorkBlockDto);
    });
  });
});
