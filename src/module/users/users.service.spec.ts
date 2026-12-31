import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';

import { UsersService } from './users.service';
import { User } from 'src/schemas/user/user.schema';
import { State } from 'src/schemas/state.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { Adc } from 'src/schemas/adc.schema';
import { RedisService } from 'src/core/services/redis/redis.service';
import { EmailQueueService } from 'src/core/queue/email-queue/email-queue.service';
import { EmailDomainValidationService } from 'src/core/email-domain-validation/email-domain-validation.service';
import { Permission, Scope } from 'src/module/auth/enum/roles-xvi-fc.enum';
import { Role } from 'src/module/auth/enum/role.enum';

import {
  createChainMock,
  makeUlbAdmin,
  makeStateAdmin,
  makeMohuaAdmin,
  makeOverridesDto,
  makeUserDoc,
  ULB_ID,
  ULB_ID_2,
  STATE_ID,
  STATE_ID_2,
  TARGET_USER_ID,
} from './test/users.fixtures';
import { AdcAuditLogService } from 'src/master/adc/audit/adc-audit-log.service';

// ─── Module setup ──────────────────────────────────────────────────────────
//
// NOTE ON DRIFT FROM THE PREVIOUS VERSION OF THIS FILE:
// - `Ulb`/`State` used to be imported from `src/admin/xvi-fc/schemas/*`, which was deleted
//   in aeea981 ("optimized and removed unwanted schemas"). The real schemas now live at
//   `src/schemas/ulb.schema.ts` / `src/schemas/state.schema.ts`.
// - UsersService's current constructor does NOT inject a `Ulb` model at all (only `User`,
//   `State`, RedisService, EmailQueueService, ConfigService) — so the old `Ulb` model
//   provider has been dropped, and Redis/EmailQueue/Config providers have been added.
// - The previous spec also tested `listUsers()`, `findAll()`, `findOne()`, `update()`, and
//   `remove()` — none of these methods exist on the current UsersService (it now only
//   exposes XVI-FC-domain methods: create, invite*, updatePermissionOverrides,
//   softDelete*StateUser/MohuaMember, updateXviFcSubrole, transferSubmitter, etc). Those
//   test blocks tested API surface that no longer exists and have been removed rather than
//   patched, since there is nothing on the service left to point them at.
// - `./test/users.fixtures` (createChainMock, makeUlbAdmin, ...) was imported by the old
//   spec but was never actually committed to the repo — it has been added alongside this
//   fix so the file can compile and run at all.

describe('UsersService', () => {
  let service: UsersService;
  let mockUserModel: ReturnType<typeof createChainMock>;
  let mockStateModel: ReturnType<typeof createChainMock>;
  let mockUlbModel: ReturnType<typeof createChainMock>;
  let mockRedisService: { get: jest.Mock; set: jest.Mock; del: jest.Mock };
  let mockEmailQueueService: { addEmailJob: jest.Mock };
  let mockConfigService: { get: jest.Mock };
  let mockEmailDomainValidation: { domainHasMxRecord: jest.Mock };

  beforeEach(async () => {
    mockUserModel = createChainMock();
    mockStateModel = createChainMock();
    mockUlbModel = createChainMock();
    mockRedisService = { get: jest.fn(), set: jest.fn(), del: jest.fn() };
    mockEmailQueueService = { addEmailJob: jest.fn().mockResolvedValue(undefined) };
    mockConfigService = { get: jest.fn().mockReturnValue('https://cityfinance.in') };
    mockEmailDomainValidation = { domainHasMxRecord: jest.fn().mockResolvedValue(true) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: getModelToken(User.name), useValue: mockUserModel },
        { provide: getModelToken(State.name), useValue: mockStateModel },
        { provide: getModelToken(Ulb.name), useValue: mockUlbModel },
        { provide: getModelToken(Adc.name), useValue: { find: jest.fn(), findById: jest.fn(), exists: jest.fn() } },
        { provide: RedisService, useValue: mockRedisService },
        { provide: EmailQueueService, useValue: mockEmailQueueService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: EmailDomainValidationService, useValue: mockEmailDomainValidation },
        { provide: AdcAuditLogService, useValue: { record: jest.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  afterEach(() => jest.clearAllMocks());

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // ─── updatePermissionOverrides() ───────────────────────────────────────

  describe('updatePermissionOverrides()', () => {
    const targetId = TARGET_USER_ID;

    it('updates overrides and returns the recomputed effective permissions', async () => {
      const targetDoc = makeUserDoc({ role: Role.ULB_EDITOR, ulb: new Types.ObjectId(ULB_ID) });
      mockUserModel.exec.mockResolvedValueOnce(targetDoc).mockResolvedValueOnce(undefined);

      const dto = makeOverridesDto({ allow: [Permission.UPLOAD_DOCUMENTS] });
      const result = await service.updatePermissionOverrides(targetId, dto, makeUlbAdmin());

      expect(result.message).toBe('Permission overrides updated successfully');
      expect(result.overrides.allow).toContain(Permission.UPLOAD_DOCUMENTS);
      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(targetId, {
        $set: { 'permissionOverrides.allow': [Permission.UPLOAD_DOCUMENTS], 'permissionOverrides.deny': [] },
      });
    });

    it('denying a permission removes it from effectivePermissions', async () => {
      const targetDoc = makeUserDoc({
        role: Role.STATE,
        xviFcSubrole: 'reviewer',
        state: new Types.ObjectId(STATE_ID),
        ulb: undefined,
      });
      mockUserModel.exec.mockResolvedValueOnce(targetDoc).mockResolvedValueOnce(undefined);

      const dto = makeOverridesDto({ deny: [Permission.MESSAGE_USERS] });
      const result = await service.updatePermissionOverrides(targetId, dto, makeStateAdmin());

      expect(result.effectivePermissions).not.toContain(Permission.MESSAGE_USERS);
    });

    it('throws 400 when same permission appears in allow and deny', async () => {
      const targetDoc = makeUserDoc({ ulb: new Types.ObjectId(ULB_ID) });
      mockUserModel.exec.mockResolvedValueOnce(targetDoc);

      const dto = makeOverridesDto({
        allow: [Permission.MESSAGE_USERS],
        deny: [Permission.MESSAGE_USERS],
      });
      await expect(service.updatePermissionOverrides(targetId, dto, makeUlbAdmin())).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws 404 when target user does not exist', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      const dto = makeOverridesDto();
      await expect(service.updatePermissionOverrides(targetId, dto, makeUlbAdmin())).rejects.toThrow(NotFoundException);
    });

    it('throws 400 for an invalid target user ID', async () => {
      const dto = makeOverridesDto();
      await expect(service.updatePermissionOverrides('not-an-object-id', dto, makeUlbAdmin())).rejects.toThrow(
        BadRequestException,
      );
    });

    // Same-tenant scoping — previously flagged (see git history) as documented in the JSDoc but
    // not enforced by the code; "admin-only" itself is the route's @RequirePermissions guard's
    // job, not this service's — these tests cover the part that IS this service's job: the
    // target must belong to the requester's own ULB/state/organization.
    describe("authorization scoping — target must belong to the requester's own tenant", () => {
      it('rejects a STATE requester acting on a user in a different state', async () => {
        const targetDoc = makeUserDoc({ role: Role.STATE, state: new Types.ObjectId(STATE_ID_2) });
        mockUserModel.exec.mockResolvedValueOnce(targetDoc);

        await expect(service.updatePermissionOverrides(targetId, makeOverridesDto(), makeStateAdmin())).rejects.toThrow(
          ForbiddenException,
        );
      });

      it('rejects a ULB requester acting on a user in a different ULB', async () => {
        const targetDoc = makeUserDoc({ ulb: new Types.ObjectId(ULB_ID_2) });
        mockUserModel.exec.mockResolvedValueOnce(targetDoc);

        await expect(service.updatePermissionOverrides(targetId, makeOverridesDto(), makeUlbAdmin())).rejects.toThrow(
          ForbiddenException,
        );
      });

      it('rejects a MoHUA requester acting on a non-MoHUA user', async () => {
        const targetDoc = makeUserDoc({ role: Role.STATE, state: new Types.ObjectId(STATE_ID) });
        mockUserModel.exec.mockResolvedValueOnce(targetDoc);

        await expect(service.updatePermissionOverrides(targetId, makeOverridesDto(), makeMohuaAdmin())).rejects.toThrow(
          ForbiddenException,
        );
      });

      it('allows a MoHUA requester to update another MoHUA user', async () => {
        const targetDoc = makeUserDoc({ role: Role.MoHUA, xviFcSubrole: 'reviewer', ulb: undefined });
        mockUserModel.exec.mockResolvedValueOnce(targetDoc).mockResolvedValueOnce(undefined);

        await expect(
          service.updatePermissionOverrides(targetId, makeOverridesDto(), makeMohuaAdmin()),
        ).resolves.toBeDefined();
      });
    });
  });

  // ─── getPermissionMatrix() / getMohuaPermissionMatrix() ────────────────

  describe('getPermissionMatrix()', () => {
    it('returns the STATE permission matrix rows', () => {
      const rows = service.getPermissionMatrix();
      expect(Array.isArray(rows)).toBe(true);
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  describe('getMohuaPermissionMatrix()', () => {
    it('returns the MoHUA permission matrix rows', () => {
      const rows = service.getMohuaPermissionMatrix();
      expect(Array.isArray(rows)).toBe(true);
      expect(rows.length).toBeGreaterThan(0);
    });

    it('reads each row from the permission the API enforces: reviewer approves, only the admin manages the team', () => {
      const row = (key: Permission) => service.getMohuaPermissionMatrix().find((r) => r.permissionKey === key);
      expect(row(Permission.APPROVE_STATE_SUBMISSIONS)).toMatchObject({ admin: true, reviewer: true, viewer: false });
      expect(row(Permission.FINAL_SUBMIT_TO_DOE)).toMatchObject({ admin: true, reviewer: true, viewer: false });
      expect(row(Permission.MANAGE_USERS)).toMatchObject({ admin: true, reviewer: false, viewer: false });
      expect(row(Permission.WRITE_ANNOUNCEMENTS)).toMatchObject({ admin: false, reviewer: false, viewer: true });
    });
  });

  describe('getMohuaMembers()', () => {
    it('returns the roster for a MoHUA requester', async () => {
      mockUserModel.exec.mockResolvedValueOnce([]);
      await expect(service.getMohuaMembers(makeMohuaAdmin())).resolves.toEqual([]);
    });

    it('rejects a non-MoHUA requester', async () => {
      await expect(service.getMohuaMembers(makeStateAdmin())).rejects.toThrow(ForbiddenException);
      expect(mockUserModel.find).not.toHaveBeenCalled();
    });
  });

  describe('inviteMohuaMember()', () => {
    const dto = {
      name: 'A',
      email: 'a@b.com',
      mobile: '9999999999',
      designation: 'Officer',
      subRole: 'VIEWER' as const,
    };

    it('rejects a non-admin-subrole MoHUA requester', async () => {
      await expect(service.inviteMohuaMember(dto, makeMohuaAdmin({ xviFcSubrole: 'viewer' }))).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockEmailDomainValidation.domainHasMxRecord).not.toHaveBeenCalled();
    });

    it('rejects a non-MoHUA requester', async () => {
      await expect(service.inviteMohuaMember(dto, makeStateAdmin())).rejects.toThrow(ForbiddenException);
      expect(mockEmailDomainValidation.domainHasMxRecord).not.toHaveBeenCalled();
    });

    it('restore: sets role back to MoHUA even if the removed document had drifted to a different role', async () => {
      const restoreDto = { ...dto, action: 'restore' as const };
      const requester = makeMohuaAdmin();
      const removedDoc = { _id: new Types.ObjectId(TARGET_USER_ID), email: dto.email, role: Role.STATE };

      mockUserModel.exec
        .mockResolvedValueOnce(null) // activeUser check — no active user with this email
        .mockResolvedValueOnce(removedDoc) // toRestore lookup
        .mockResolvedValueOnce({ ...removedDoc, role: Role.MoHUA }); // findByIdAndUpdate result
      mockUserModel.exists.mockResolvedValue(null); // no race conflict

      await service.inviteMohuaMember(restoreDto, requester);

      // The restore lookup must not filter on isDeleted — removed members now carry isDeleted:
      // true too, so filtering on isDeleted: false here would make them permanently unrestorable.
      expect(mockUserModel.findOne).toHaveBeenCalledWith({ email: dto.email, isDeleted: true, isXviFcdeleted: true });
      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(
        removedDoc._id,
        expect.objectContaining({ $set: expect.objectContaining({ role: Role.MoHUA, isDeleted: false }) }),
        expect.any(Object),
      );
    });
  });

  // ─── PMU and DoE teams share the MoHUA team logic (one set of methods, parameterised by team) ───

  describe('PMU / DoE team management', () => {
    const dto = {
      name: 'A',
      email: 'a@b.com',
      mobile: '9999999999',
      designation: 'Officer',
      subRole: 'VIEWER' as const,
    };
    const pmuAdmin = () => makeMohuaAdmin({ role: Role.MOHUA_PMU });
    const doeAdmin = () => makeMohuaAdmin({ role: Role.XVIFC_DOE });

    it('lists the roster only for a member of that team', async () => {
      mockUserModel.exec.mockResolvedValueOnce([]);
      await expect(service.getDoeMembers(doeAdmin())).resolves.toEqual([]);
      await expect(service.getPmuMembers(doeAdmin())).rejects.toThrow(ForbiddenException);
      await expect(service.getDoeMembers(makeMohuaAdmin())).rejects.toThrow(ForbiddenException);
    });

    it("lets MoHUA and PMU read each other's roster, but never DoE's", async () => {
      mockUserModel.exec.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      await expect(service.getPmuMembers(makeMohuaAdmin())).resolves.toEqual([]);
      await expect(service.getMohuaMembers(pmuAdmin())).resolves.toEqual([]);
      await expect(service.getDoeMembers(pmuAdmin())).rejects.toThrow(ForbiddenException);
      await expect(service.getMohuaMembers(doeAdmin())).rejects.toThrow(ForbiddenException);
    });

    it("keeps one team's Submitter out of another team's invite", async () => {
      await expect(service.invitePmuMember(dto, makeMohuaAdmin())).rejects.toThrow(ForbiddenException);
      await expect(service.inviteDoeMember(dto, pmuAdmin())).rejects.toThrow(ForbiddenException);
      await expect(
        service.inviteDoeMember(dto, makeMohuaAdmin({ role: Role.XVIFC_DOE, xviFcSubrole: 'viewer' })),
      ).rejects.toThrow(ForbiddenException);
      expect(mockEmailDomainValidation.domainHasMxRecord).not.toHaveBeenCalled();
    });

    it('restore: puts a removed member back into the DoE team with the DoE role', async () => {
      const removedDoc = { _id: new Types.ObjectId(TARGET_USER_ID), email: dto.email, role: Role.XVIFC_DOE };
      mockUserModel.exec
        .mockResolvedValueOnce(null) // no active user with this email
        .mockResolvedValueOnce(removedDoc) // toRestore lookup
        .mockResolvedValueOnce(removedDoc); // findByIdAndUpdate result
      mockUserModel.exists.mockResolvedValue(null);

      await service.inviteDoeMember({ ...dto, action: 'restore' as const }, doeAdmin());

      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(
        removedDoc._id,
        expect.objectContaining({ $set: expect.objectContaining({ role: Role.XVIFC_DOE, isDeleted: false }) }),
        expect.any(Object),
      );
    });

    it('builds each matrix from the real permission table', () => {
      const doe = service.getDoePermissionMatrix();
      expect(doe.find((r) => r.label === 'Manage team')).toMatchObject({ admin: true, reviewer: false, viewer: false });
      expect(doe.every((r) => r.viewer === (r.label !== 'Manage team'))).toBe(true);

      const pmu = service.getPmuPermissionMatrix();
      expect(pmu.find((r) => r.label === 'Approve / return state submissions')).toMatchObject({
        admin: true,
        reviewer: true,
        viewer: false,
      });
      expect(pmu.find((r) => r.label === 'Manage team')).toMatchObject({ admin: true, reviewer: false, viewer: false });
      expect(pmu.find((r) => r.label === 'View state submissions')).toMatchObject({ viewer: true });
    });
  });

  describe('inviteStateMember()', () => {
    const dto = {
      name: 'A',
      email: 'a@b.com',
      mobile: '9999999999',
      designation: 'Officer',
      subRole: 'VIEWER' as const,
    };

    it('restore: sets role back to STATE even if the removed document had drifted to a different role (e.g. MoHUA)', async () => {
      const restoreDto = { ...dto, action: 'restore' as const };
      const requester = makeStateAdmin();
      const removedDoc = { _id: new Types.ObjectId(TARGET_USER_ID), email: dto.email, role: Role.MoHUA };

      mockUserModel.exec
        .mockResolvedValueOnce(null) // activeUser check — no active user with this email
        .mockResolvedValueOnce(removedDoc) // toRestore lookup
        .mockResolvedValueOnce({ ...removedDoc, role: Role.STATE, state: requester.state }); // findByIdAndUpdate result
      mockUserModel.exists.mockResolvedValue(null); // no race conflict

      await service.inviteStateMember(restoreDto, requester);

      // The restore lookup must not filter on isDeleted — removed members now carry isDeleted:
      // true too, so filtering on isDeleted: false here would make them permanently unrestorable.
      expect(mockUserModel.findOne).toHaveBeenCalledWith({ email: dto.email, isDeleted: true, isXviFcdeleted: true });
      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(
        removedDoc._id,
        expect.objectContaining({ $set: expect.objectContaining({ role: Role.STATE, isDeleted: false }) }),
        expect.any(Object),
      );
    });
  });

  // ─── issueProfileSaveToken() ─────────────────────────────────────────────

  describe('issueProfileSaveToken()', () => {
    it('issues a token and stores it in redis when the user exists', async () => {
      mockUserModel.exec.mockResolvedValueOnce({ _id: new Types.ObjectId(TARGET_USER_ID) });

      const result = await service.issueProfileSaveToken(TARGET_USER_ID);

      expect(result.token).toEqual(expect.any(String));
      expect(mockRedisService.set).toHaveBeenCalledWith(`profile_save_token:${TARGET_USER_ID}`, result.token, 120);
    });

    it('throws 404 when the user does not exist', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      await expect(service.issueProfileSaveToken(TARGET_USER_ID)).rejects.toThrow(NotFoundException);
    });

    it('throws 400 for an invalid user id', async () => {
      await expect(service.issueProfileSaveToken('not-an-object-id')).rejects.toThrow(BadRequestException);
    });
  });

  // ─── updateProfileContacts() ─────────────────────────────────────────────

  describe('updateProfileContacts()', () => {
    it('rejects a ULB self-update that sets isXviFcEmailVerified with no saveToken (the exact thing the original vulnerability faked)', async () => {
      const requester = makeUlbAdmin({ _id: TARGET_USER_ID });
      mockUserModel.exec.mockResolvedValueOnce(makeUserDoc());

      await expect(
        service.updateProfileContacts(TARGET_USER_ID, { isXviFcEmailVerified: true }, requester),
      ).rejects.toThrow(BadRequestException);

      expect(mockRedisService.get).not.toHaveBeenCalled();
    });

    it('rejects a ULB self-update whose saveToken does not match what is stored in redis', async () => {
      const requester = makeUlbAdmin({ _id: TARGET_USER_ID });
      mockUserModel.exec.mockResolvedValueOnce(makeUserDoc());
      mockRedisService.get.mockResolvedValueOnce('a-different-token');

      await expect(
        service.updateProfileContacts(
          TARGET_USER_ID,
          { isXviFcEmailVerified: true, saveToken: 'wrong-token' },
          requester,
        ),
      ).rejects.toThrow('Save token is invalid or expired. Please verify your email again.');
    });

    it('accepts a ULB self-update that sets isXviFcEmailVerified with a valid saveToken', async () => {
      const requester = makeUlbAdmin({ _id: TARGET_USER_ID });
      mockUserModel.exec
        .mockResolvedValueOnce(makeUserDoc())
        .mockResolvedValueOnce(makeUserDoc({ isXviFcEmailVerified: true }));
      mockRedisService.get.mockResolvedValueOnce('good-token');

      await service.updateProfileContacts(
        TARGET_USER_ID,
        { isXviFcEmailVerified: true, saveToken: 'good-token' },
        requester,
      );

      expect(mockRedisService.del).toHaveBeenCalledWith(`profile_save_token:${TARGET_USER_ID}`);
    });

    it('accepts a ULB self-update with no saveToken when only non-email fields change', async () => {
      // The "People & Roles" page edits name/mobile without ever obtaining a saveToken — only
      // the two verification flags need OTP re-proof, not routine contact edits.
      const requester = makeUlbAdmin({ _id: TARGET_USER_ID });
      mockUserModel.exec.mockResolvedValueOnce(makeUserDoc()).mockResolvedValueOnce(makeUserDoc({ name: 'New Name' }));

      const result = await service.updateProfileContacts(TARGET_USER_ID, { name: 'New Name' }, requester);

      expect(mockRedisService.get).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ message: 'Profile contacts updated successfully' }));
    });

    it('rejects a ULB self-update that changes commissionerEmail with no saveToken — "People & Roles" now has its own OTP step', async () => {
      const requester = makeUlbAdmin({ _id: TARGET_USER_ID });
      mockUserModel.exec.mockResolvedValueOnce(makeUserDoc());

      await expect(
        service.updateProfileContacts(TARGET_USER_ID, { commissionerEmail: 'new@ulb.gov.in' }, requester),
      ).rejects.toThrow(BadRequestException);

      expect(mockRedisService.get).not.toHaveBeenCalled();
    });

    it('accepts a ULB self-update to commissionerEmail with a valid saveToken', async () => {
      const requester = makeUlbAdmin({ _id: TARGET_USER_ID });
      mockUserModel.exec
        .mockResolvedValueOnce(makeUserDoc())
        .mockResolvedValueOnce(makeUserDoc({ commissionerEmail: 'new@ulb.gov.in' }));
      mockRedisService.get.mockResolvedValueOnce('good-token');

      await service.updateProfileContacts(
        TARGET_USER_ID,
        { commissionerEmail: 'new@ulb.gov.in', saveToken: 'good-token' },
        requester,
      );

      expect(mockRedisService.del).toHaveBeenCalledWith(`profile_save_token:${TARGET_USER_ID}`);
    });

    it('accepts a ULB self-update with no saveToken when the resent commissionerEmail is unchanged', async () => {
      // "People & Roles" always resends the current email alongside an edited name, since it's
      // one form per contact card, not one input per field — this must not be mistaken for an
      // actual email change and shouldn't force an OTP round-trip when nothing email-related moved.
      const requester = makeUlbAdmin({ _id: TARGET_USER_ID });
      mockUserModel.exec
        .mockResolvedValueOnce(makeUserDoc({ commissionerEmail: 'unchanged@ulb.gov.in' }))
        .mockResolvedValueOnce(makeUserDoc({ commissionerName: 'New Name' }));

      await service.updateProfileContacts(
        TARGET_USER_ID,
        { commissionerName: 'New Name', commissionerEmail: 'unchanged@ulb.gov.in' },
        requester,
      );

      expect(mockRedisService.get).not.toHaveBeenCalled();
    });
  });

  // ─── softDeleteStateUser() ───────────────────────────────────────────────

  describe('softDeleteStateUser()', () => {
    it('marks a non-admin STATE user as removed from XVI-FC and from the whole platform', async () => {
      const targetDoc = makeUserDoc({ role: Role.STATE, xviFcSubrole: 'reviewer', state: new Types.ObjectId(STATE_ID) });
      mockUserModel.exec.mockResolvedValueOnce(targetDoc).mockResolvedValueOnce(undefined);

      const result = await service.softDeleteStateUser(TARGET_USER_ID, makeStateAdmin());

      expect(result.message).toBe('Member removed from the XVI-FC portal');
      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(TARGET_USER_ID, {
        $set: { isXviFcdeleted: true, isDeleted: true },
      });
    });

    it('throws 400 when trying to remove the STATE admin', async () => {
      const targetDoc = makeUserDoc({ role: Role.STATE, xviFcSubrole: 'admin', state: new Types.ObjectId(STATE_ID) });
      mockUserModel.exec.mockResolvedValueOnce(targetDoc);

      await expect(service.softDeleteStateUser(TARGET_USER_ID, makeStateAdmin())).rejects.toThrow(BadRequestException);
    });

    it('throws 404 when target user does not exist', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      await expect(service.softDeleteStateUser(TARGET_USER_ID, makeStateAdmin())).rejects.toThrow(NotFoundException);
    });
  });

  // ─── adminCreateUser() ──────────────────────────────────────────────────

  describe('adminCreateUser()', () => {
    const platformAdmin = makeStateAdmin({ scope: Scope.ADMIN, state: undefined });
    const baseDto = {
      name: 'User 10',
      email: 'user10_16fc@cityfinance.in',
      mobile: '8987654321',
      designation: 'XVIFC_USER',
      role: Role.XVIFC,
    };

    it('rejects a non-ADMIN requester', async () => {
      await expect(service.adminCreateUser(baseDto as any, makeStateAdmin())).rejects.toThrow(ForbiddenException);
      expect(mockUserModel.findOne).not.toHaveBeenCalled();
    });

    it('rejects when the email is already active', async () => {
      mockUserModel.exec.mockResolvedValueOnce({ _id: new Types.ObjectId(TARGET_USER_ID) });
      await expect(service.adminCreateUser(baseDto as any, platformAdmin)).rejects.toThrow(HttpException);
      expect(mockUserModel.create).not.toHaveBeenCalled();
    });

    it('creates a non-scoped role (XVIFC) with no state/ulb and no subRole', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null); // no active email conflict
      mockUserModel.create.mockResolvedValue({ _id: new Types.ObjectId(TARGET_USER_ID), ...baseDto, isActive: true });

      const result = await service.adminCreateUser(baseDto as any, platformAdmin);

      expect(result.role).toBe(Role.XVIFC);
      expect(result.stateId).toBeNull();
      expect(result.ulbId).toBeNull();
      expect(mockUserModel.create).toHaveBeenCalledWith(
        expect.objectContaining({ role: Role.XVIFC, state: null, ulb: null, xviFcSubrole: null }),
      );
    });

    it('passes isNodalOfficer through to the created user, defaulting to false when omitted', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      mockUserModel.create.mockResolvedValue({ _id: new Types.ObjectId(TARGET_USER_ID), ...baseDto, isActive: true });

      await service.adminCreateUser({ ...baseDto, isNodalOfficer: true } as any, platformAdmin);
      expect(mockUserModel.create).toHaveBeenCalledWith(expect.objectContaining({ isNodalOfficer: true }));

      mockUserModel.exec.mockResolvedValueOnce(null);
      await service.adminCreateUser(baseDto as any, platformAdmin);
      expect(mockUserModel.create).toHaveBeenCalledWith(expect.objectContaining({ isNodalOfficer: false }));
    });

    it('rejects a STATE-family role with no stateId', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      await expect(
        service.adminCreateUser({ ...baseDto, role: Role.STATE, subRole: 'EDITOR' } as any, platformAdmin),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a STATE-family role whose stateId does not exist', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null); // active-email check
      mockStateModel.exec.mockResolvedValueOnce(null); // State.findById → not found

      await expect(
        service.adminCreateUser(
          { ...baseDto, role: Role.STATE, subRole: 'EDITOR', stateId: STATE_ID } as any,
          platformAdmin,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('creates a STATE-family role user, mapping EDITOR → reviewer', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      mockStateModel.exec.mockResolvedValueOnce({ _id: new Types.ObjectId(STATE_ID) });
      mockUserModel.create.mockResolvedValue({
        _id: new Types.ObjectId(TARGET_USER_ID),
        ...baseDto,
        role: Role.STATE,
        state: new Types.ObjectId(STATE_ID),
        xviFcSubrole: 'reviewer',
        isActive: true,
      });

      const result = await service.adminCreateUser(
        { ...baseDto, role: Role.STATE, subRole: 'EDITOR', stateId: STATE_ID } as any,
        platformAdmin,
      );

      expect(result.subRole).toBe('reviewer');
      expect(result.stateId).toBe(STATE_ID);
      expect(mockUserModel.create).toHaveBeenCalledWith(expect.objectContaining({ xviFcSubrole: 'reviewer' }));
    });

    it('rejects a ULB-family role with no ulbId', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      await expect(
        service.adminCreateUser({ ...baseDto, role: Role.ULB, subRole: 'VIEWER' } as any, platformAdmin),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects subRole for a role that has no subrole vocabulary', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      await expect(
        service.adminCreateUser({ ...baseDto, role: Role.XVIFC, subRole: 'EDITOR' } as any, platformAdmin),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ─── adminUpdateUser() ──────────────────────────────────────────────────

  describe('adminUpdateUser()', () => {
    const platformAdmin = makeStateAdmin({ scope: Scope.ADMIN, state: undefined });

    it('rejects a non-ADMIN requester', async () => {
      await expect(service.adminUpdateUser(TARGET_USER_ID, { name: 'X' }, makeStateAdmin())).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('throws 404 when the target user does not exist', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      await expect(service.adminUpdateUser(TARGET_USER_ID, { name: 'X' }, platformAdmin)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('updates a simple field without touching role/state/ulb', async () => {
      const targetDoc = makeUserDoc({ role: Role.STATE, state: new Types.ObjectId(STATE_ID), ulb: undefined });
      mockUserModel.exec
        .mockResolvedValueOnce(targetDoc) // findOne target
        .mockResolvedValueOnce({ ...targetDoc, name: 'Renamed' }); // findByIdAndUpdate result

      const result = await service.adminUpdateUser(TARGET_USER_ID, { name: 'Renamed' }, platformAdmin);

      expect(result.name).toBe('Renamed');
      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(
        TARGET_USER_ID,
        { $set: { name: 'Renamed' } },
        { new: true },
      );
    });

    it('updates isNodalOfficer when explicitly sent', async () => {
      const targetDoc = makeUserDoc({ role: Role.STATE, state: new Types.ObjectId(STATE_ID), ulb: undefined });
      mockUserModel.exec.mockResolvedValueOnce(targetDoc).mockResolvedValueOnce({ ...targetDoc, isNodalOfficer: true });

      await service.adminUpdateUser(TARGET_USER_ID, { isNodalOfficer: true }, platformAdmin);

      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(
        TARGET_USER_ID,
        { $set: { isNodalOfficer: true } },
        { new: true },
      );
    });

    it('clears the stale state field when role changes from STATE to a non-scoped role', async () => {
      const targetDoc = makeUserDoc({
        role: Role.STATE,
        state: new Types.ObjectId(STATE_ID),
        ulb: undefined,
        xviFcSubrole: 'reviewer',
      });
      mockUserModel.exec
        .mockResolvedValueOnce(targetDoc)
        .mockResolvedValueOnce({ ...targetDoc, role: Role.XVIFC, state: null, xviFcSubrole: null });

      await service.adminUpdateUser(TARGET_USER_ID, { role: Role.XVIFC }, platformAdmin);

      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(
        TARGET_USER_ID,
        { $set: expect.objectContaining({ role: Role.XVIFC, state: null, ulb: null, xviFcSubrole: null }) },
        { new: true },
      );
    });

    it('rejects a role change to a STATE-family role with no stateId supplied', async () => {
      const targetDoc = makeUserDoc({ role: Role.XVIFC, state: undefined, ulb: undefined });
      mockUserModel.exec.mockResolvedValueOnce(targetDoc);

      await expect(service.adminUpdateUser(TARGET_USER_ID, { role: Role.STATE }, platformAdmin)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects when the new email/mobile collides with another active user', async () => {
      const targetDoc = makeUserDoc({ role: Role.XVIFC, state: undefined, ulb: undefined });
      mockUserModel.exec
        .mockResolvedValueOnce(targetDoc) // findOne target
        .mockResolvedValueOnce({ _id: new Types.ObjectId() }); // duplicate check

      await expect(
        service.adminUpdateUser(TARGET_USER_ID, { email: 'taken@example.com' }, platformAdmin),
      ).rejects.toThrow(HttpException);
      expect(mockUserModel.findByIdAndUpdate).not.toHaveBeenCalled();
    });
  });

  // ─── adminSoftDeleteUser() ──────────────────────────────────────────────

  describe('adminSoftDeleteUser()', () => {
    const platformAdmin = makeStateAdmin({ scope: Scope.ADMIN, state: undefined });

    it('rejects a non-ADMIN requester', async () => {
      await expect(service.adminSoftDeleteUser(TARGET_USER_ID, makeStateAdmin())).rejects.toThrow(ForbiddenException);
      expect(mockUserModel.findById).not.toHaveBeenCalled();
    });

    it('throws 404 when the target user does not exist', async () => {
      mockUserModel.exec.mockResolvedValueOnce(null);
      await expect(service.adminSoftDeleteUser(TARGET_USER_ID, platformAdmin)).rejects.toThrow(NotFoundException);
    });

    it('soft-deletes a user that is not yet deleted', async () => {
      mockUserModel.exec.mockResolvedValueOnce(makeUserDoc({ isDeleted: false, isXviFcdeleted: false }));

      const result = await service.adminSoftDeleteUser(TARGET_USER_ID, platformAdmin);

      expect(mockUserModel.findByIdAndUpdate).toHaveBeenCalledWith(TARGET_USER_ID, {
        $set: { isDeleted: true, isXviFcdeleted: true },
      });
      expect(result).toEqual({ message: 'User deleted successfully' });
    });

    it('returns an already-deleted message without writing again', async () => {
      mockUserModel.exec.mockResolvedValueOnce(makeUserDoc({ isDeleted: true, isXviFcdeleted: true }));

      const result = await service.adminSoftDeleteUser(TARGET_USER_ID, platformAdmin);

      expect(mockUserModel.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(result).toEqual({ message: 'User is already deleted' });
    });
  });
});
