import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { getModelToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import { Types } from 'mongoose';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { S3Service } from 'src/core/s3/s3.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { AnnouncementView } from 'src/schemas/announcement/announcement-view.schema';
import { Announcement } from 'src/schemas/announcement/announcement.schema';
import { State } from 'src/schemas/state.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { User } from 'src/schemas/user/user.schema';
import { audienceFilter, statusFilter } from './announcement-access.util';
import { AnnouncementsService } from './announcements.service';

const KERALA = new Types.ObjectId();
const TELANGANA = new Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;

const makeUser = (role: string, extra: Partial<AuthUser> = {}): AuthUser =>
  ({ _id: String(new Types.ObjectId()), role, scope: null, accessLevel: null, ...extra }) as AuthUser;
const viewer = () => makeUser('MoHUA', { xviFcSubrole: 'viewer' });

const makeRow = (extra: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(),
  title: 'Upload window is open',
  message: 'Text',
  audience: 'EVERYONE',
  roles: [],
  states: [],
  publishedAt: new Date(Date.now() - DAY),
  expiryDate: '2099-01-01',
  endsAt: new Date(Date.now() + DAY),
  attachment: null,
  publishedBy: { userId: new Types.ObjectId(), name: 'Sofia Dahiya', designation: 'Principal CCA' },
  withdrawnAt: null,
  ...extra,
});

/** A Mongoose query whose chain methods return itself. */
const query = (result: unknown) => {
  const q: Record<string, jest.Mock> = { exec: jest.fn().mockResolvedValue(result) };
  for (const m of ['sort', 'skip', 'limit', 'select', 'lean']) q[m] = jest.fn(() => q);
  return q;
};

const form = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    title: 'Upload window is open',
    message: 'Upload your accounts.',
    audience: 'EVERYONE',
    expiryDate: '2099-01-01',
    ...extra,
  });
const pdf = (content = '%PDF-1.7 x', originalname = 'Guide.pdf') => {
  const buffer = Buffer.from(content);
  return { buffer, originalname, size: buffer.length };
};

describe('AnnouncementsService', () => {
  let service: AnnouncementsService;
  const announcements = {
    find: jest.fn(),
    findOne: jest.fn(),
    countDocuments: jest.fn(),
    create: jest.fn(),
    updateOne: jest.fn(),
    exists: jest.fn(),
  };
  const views = { bulkWrite: jest.fn(), aggregate: jest.fn() };
  const users = { findById: jest.fn() };
  const states = { find: jest.fn(), countDocuments: jest.fn() };
  const ulbs = { findById: jest.fn() };
  const s3 = { uploadPrivate: jest.fn(), deleteObject: jest.fn() };
  const fileToken = { signFileUrlForSession: jest.fn((k: string) => `signed:${k}`) };

  beforeEach(async () => {
    jest.resetAllMocks();
    announcements.find.mockReturnValue(query([]));
    announcements.countDocuments.mockReturnValue(query(0));
    announcements.create.mockResolvedValue({ _id: new Types.ObjectId() });
    users.findById.mockReturnValue(query({ name: 'Sofia Dahiya', designation: ' Principal CCA ' }));
    states.find.mockReturnValue(
      query([
        { _id: KERALA, name: 'Kerala' },
        { _id: TELANGANA, name: 'Telangana' },
      ]),
    );
    states.countDocuments.mockReturnValue(query(1));
    views.aggregate.mockReturnValue(query([]));
    views.bulkWrite.mockResolvedValue({});
    s3.uploadPrivate.mockResolvedValue('');
    s3.deleteObject.mockResolvedValue(undefined);
    fileToken.signFileUrlForSession.mockImplementation((k: string) => `signed:${k}`);

    const moduleRef = await Test.createTestingModule({
      providers: [
        AnnouncementsService,
        { provide: getModelToken(Announcement.name), useValue: announcements },
        { provide: getModelToken(AnnouncementView.name), useValue: views },
        { provide: getModelToken(User.name), useValue: users },
        { provide: getModelToken(State.name), useValue: states },
        { provide: getModelToken(Ulb.name), useValue: ulbs },
        { provide: S3Service, useValue: s3 },
        { provide: FileTokenService, useValue: fileToken },
      ],
    }).compile();
    service = moduleRef.get(AnnouncementsService);
  });

  describe('who can write', () => {
    const others: [string, AuthUser][] = [
      ['MoHUA admin', makeUser('MoHUA', { xviFcSubrole: 'admin' })],
      ['MoHUA reviewer', makeUser('MoHUA', { xviFcSubrole: 'reviewer' })],
      ['MoHUA with no sub-role', makeUser('MoHUA', { xviFcSubrole: null })],
      ['ADMIN', makeUser('ADMIN')],
      ['PMU viewer', makeUser('MOHUA_PMU', { xviFcSubrole: 'viewer' })],
      ['DoE viewer', makeUser('XVIFC_DOE', { xviFcSubrole: 'viewer' })],
      ['State viewer', makeUser('STATE', { xviFcSubrole: 'viewer', state: KERALA })],
      ['ULB', makeUser('ULB', { state: KERALA })],
      [
        'viewer whose permission was denied',
        makeUser('MoHUA', {
          xviFcSubrole: 'viewer',
          permissionOverrides: { allow: [], deny: ['WRITE_ANNOUNCEMENTS' as never] },
        }),
      ],
    ];
    it.each(others)('refuses a %s', async (_name, user) => {
      await expect(service.publish(form(), undefined, user)).rejects.toThrow(ForbiddenException);
      await expect(service.withdraw(String(new Types.ObjectId()), user)).rejects.toThrow(ForbiddenException);
      expect((await service.latest(user)).canWrite).toBe(false);
      expect(announcements.create).not.toHaveBeenCalled();
      expect(announcements.updateOne).not.toHaveBeenCalled();
    });

    it('allows a MoHUA viewer', async () => {
      await expect(service.publish(form(), undefined, viewer())).resolves.toHaveProperty('id');
      expect((await service.latest(viewer())).canWrite).toBe(true);
    });
  });

  describe('publish', () => {
    it("keeps the publisher's name and designation and the end date", async () => {
      await service.publish(form({ expiryDate: '2098-12-31' }), undefined, viewer());
      expect(announcements.create).toHaveBeenCalledWith(
        expect.objectContaining({
          publishedBy: expect.objectContaining({ name: 'Sofia Dahiya', designation: 'Principal CCA' }) as unknown,
          endsAt: new Date('2099-01-01T00:00:00+05:30'),
          attachment: null,
        }),
      );
    });

    it('returns one message per wrong field and saves nothing', async () => {
      const err = await service
        .publish(form({ title: 'short', expiryDate: '2020-01-01' }), pdf('MZ not a pdf'), viewer())
        .catch((e: BadRequestException) => e);
      const body = (err as BadRequestException).getResponse() as { code: string; data: { errors: object } };
      expect(body.code).toBe('ANNOUNCEMENT_INVALID_FIELDS');
      expect(Object.keys(body.data.errors).sort()).toEqual(['expiryDate', 'file', 'title']);
      expect(s3.uploadPrivate).not.toHaveBeenCalled();
      expect(announcements.create).not.toHaveBeenCalled();
    });

    it('refuses a State that does not exist and unreadable JSON', async () => {
      states.countDocuments.mockReturnValue(query(0));
      const body = form({ audience: 'STATES', states: [String(new Types.ObjectId())] });
      await expect(service.publish(body, undefined, viewer())).rejects.toThrow('Select States from the list.');
      await expect(service.publish('{', undefined, viewer())).rejects.toThrow(BadRequestException);
    });

    it('stores the PDF privately under a safe name', async () => {
      const name = Buffer.from('दिशा/निर्देश.pdf', 'utf8').toString('latin1');
      await service.publish(form(), pdf(undefined, name), viewer());
      const [key] = s3.uploadPrivate.mock.calls[0] as [string];
      expect(key).toMatch(/^announcements\/[0-9a-f-]{36}\/दिशा_निर्देश\.pdf$/);
    });

    it('removes the stored PDF when the save fails', async () => {
      announcements.create.mockRejectedValue(new Error('db down'));
      await expect(service.publish(form(), pdf(), viewer())).rejects.toThrow('db down');
      expect(s3.deleteObject).toHaveBeenCalledWith((s3.uploadPrivate.mock.calls[0] as [string])[0]);
    });
  });

  describe('withdraw', () => {
    it('withdraws once, succeeds on a repeat, and 404s on an unknown id', async () => {
      const id = String(new Types.ObjectId());
      announcements.updateOne.mockReturnValue(query({ matchedCount: 1 }));
      await expect(service.withdraw(id, viewer())).resolves.toEqual({ id });
      announcements.updateOne.mockReturnValue(query({ matchedCount: 0 }));
      announcements.exists.mockResolvedValue({ _id: id });
      await expect(service.withdraw(id, viewer())).resolves.toEqual({ id });
      announcements.exists.mockResolvedValue(null);
      await expect(service.withdraw(id, viewer())).rejects.toThrow(NotFoundException);
    });
  });

  describe('who sees what', () => {
    const filterOf = () => (announcements.find.mock.calls[0] as [{ $and: Record<string, unknown>[] }])[0].$and[0];

    it('ignores the status asked for by anyone but MoHUA', async () => {
      const user = makeUser('ULB', { state: KERALA });
      const res = await service.list({ page: 1, limit: 20, status: 'ALL' }, user);
      expect(filterOf()).toMatchObject({ withdrawnAt: null, endsAt: { $gt: expect.any(Date) as Date } });
      expect(filterOf()).toMatchObject(audienceFilter('ULB', KERALA));
      expect(res.canFilterStatus).toBe(false);
    });

    it('gives MoHUA every announcement, whatever its audience', async () => {
      const res = await service.list({ page: 1, limit: 20, status: 'ALL' }, viewer());
      expect(filterOf()).toEqual({});
      expect(res.canFilterStatus).toBe(true);
    });

    it('builds the audience from the role and the State', () => {
      expect(audienceFilter('STATE', KERALA)).toEqual({
        $or: [
          { audience: 'EVERYONE' },
          { audience: 'ROLES', roles: { $in: ['STATE'] } },
          { audience: 'STATES', states: KERALA },
        ],
      });
      expect(audienceFilter('PARTNER', null)).toEqual({
        $or: [{ audience: 'EVERYONE' }, { audience: 'ROLES', roles: { $in: ['PARTNER'] } }],
      });
      expect(audienceFilter('XVIFC_DOE', null)).toEqual({ $or: [{ audience: 'EVERYONE' }] });
    });

    it('tells expired from archived by whether an expiry date was set', () => {
      const now = new Date();
      expect(statusFilter('EXPIRED', now)).toMatchObject({ expiryDate: { $ne: null } });
      expect(statusFilter('ARCHIVED', now)).toMatchObject({ expiryDate: null });
    });

    it("uses the ULB's State when the account has none", async () => {
      ulbs.findById.mockReturnValue(query({ state: KERALA }));
      announcements.find.mockReturnValue(query([makeRow()]));
      await service.latest(makeUser('ULB', { ulb: new Types.ObjectId() }));
      expect(announcements.find).toHaveBeenCalledWith(expect.objectContaining(audienceFilter('ULB', KERALA)));
      expect(views.bulkWrite).toHaveBeenCalledTimes(1);
    });
  });

  describe('an announcement named in a link', () => {
    const ask = { page: 1, limit: 20, status: 'ACTIVE' as const };

    it('returns the page that holds it, and counts views on that page only', async () => {
      const target = makeRow();
      const rows = query([target]);
      announcements.findOne.mockReturnValue(query(target));
      announcements.find.mockReturnValue(rows);
      announcements.countDocuments.mockReturnValueOnce(query(40)).mockReturnValue(query(45));
      const res = await service.list({ ...ask, open: String(target._id) }, makeUser('ULB', { state: KERALA }));
      expect(res).toMatchObject({ page: 3, total: 45, totalPages: 3 });
      expect(rows.skip).toHaveBeenCalledWith(40);
      expect(announcements.find).toHaveBeenCalledTimes(1);
      expect(views.bulkWrite).toHaveBeenCalledWith([expect.anything()], { ordered: false });
    });

    it('looks only among those the user can see, and keeps the page asked for when it is not there', async () => {
      announcements.findOne.mockReturnValue(query(null));
      const id = new Types.ObjectId();
      const res = await service.list({ ...ask, page: 2, open: String(id) }, makeUser('ULB', { state: KERALA }));
      expect(res.page).toBe(2);
      const [visible] = announcements.find.mock.calls[0] as [object];
      expect(announcements.findOne).toHaveBeenCalledWith({ $and: [visible, { _id: id }] });
    });

    it('ignores an id that is not one', async () => {
      expect((await service.list({ ...ask, open: 'x' }, viewer())).page).toBe(1);
      expect(announcements.findOne).not.toHaveBeenCalled();
    });
  });

  describe('views', () => {
    it('records each announcement shown once per user, under the State of the user', async () => {
      const row = makeRow();
      announcements.find.mockReturnValue(query([row]));
      const user = makeUser('ULB', { state: KERALA });
      await service.latest(user);
      const [ops, options] = views.bulkWrite.mock.calls[0] as [
        { updateOne: { filter: object; update: { $setOnInsert: object }; upsert: boolean } }[],
        object,
      ];
      expect(options).toEqual({ ordered: false });
      expect(ops[0].updateOne.filter).toEqual({ announcementId: row._id, userId: new Types.ObjectId(user._id) });
      expect(ops[0].updateOne.update.$setOnInsert).toMatchObject({ stateId: KERALA });
      expect(ops[0].updateOne.upsert).toBe(true);
    });

    it('does not count MoHUA or a user with no State', async () => {
      announcements.find.mockReturnValue(query([makeRow()]));
      await service.latest(makeUser('MoHUA', { xviFcSubrole: 'viewer', state: KERALA }));
      await service.latest(makeUser('PARTNER'));
      expect(views.bulkWrite).not.toHaveBeenCalled();
    });

    it('still returns the announcements when the count cannot be saved', async () => {
      announcements.find.mockReturnValue(query([makeRow()]));
      views.bulkWrite.mockRejectedValue(new Error('db busy'));
      jest.spyOn(service['logger'], 'error').mockImplementation();
      expect((await service.latest(makeUser('ULB', { state: KERALA }))).items).toHaveLength(1);
    });

    it('gives writers the views by State, highest first, and nobody else', async () => {
      const row = makeRow({ attachment: { key: 'announcements/x/a.pdf', name: 'a.pdf', size: 3 } });
      announcements.find.mockReturnValue(query([row]));
      views.aggregate.mockReturnValue(
        query([
          { announcementId: row._id, stateId: TELANGANA, count: 12 },
          { announcementId: row._id, stateId: KERALA, count: 88 },
        ]),
      );
      const page = { page: 1, limit: 20, status: 'ACTIVE' as const };
      const [item] = (await service.list(page, viewer())).items;
      expect(item.viewsByState).toEqual([
        { state: 'Kerala', count: 88 },
        { state: 'Telangana', count: 12 },
      ]);
      expect(item.attachment?.url).toBe('signed:announcements/x/a.pdf');

      for (const user of [makeUser('ULB', { state: KERALA }), makeUser('MoHUA', { xviFcSubrole: 'admin' })]) {
        expect((await service.list(page, user)).items[0]).not.toHaveProperty('viewsByState');
      }
    });
  });

  it('tags an announcement as new for 7 days', async () => {
    announcements.find.mockReturnValue(
      query([
        makeRow({ publishedAt: new Date(Date.now() - 7 * DAY + 60_000) }),
        makeRow({ publishedAt: new Date(Date.now() - 7 * DAY - 60_000) }),
      ]),
    );
    expect((await service.latest(viewer())).items.map((i) => i.isNew)).toEqual([true, false]);
  });
});
