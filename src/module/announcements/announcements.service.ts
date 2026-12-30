import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'crypto';
import { type FilterQuery, Model, Types } from 'mongoose';
import { FileTokenService } from 'src/core/file-token/file-token.service';
import { S3Service } from 'src/core/s3/s3.service';
import type { AuthUser } from 'src/module/auth/auth-user.interface';
import { sanitizeFilename } from 'src/module/file/file-response.util';
import { AnnouncementView } from 'src/schemas/announcement/announcement-view.schema';
import {
  Announcement,
  type AnnouncementAudience,
  type AnnouncementFile,
  type AnnouncementRole,
} from 'src/schemas/announcement/announcement.schema';
import { State } from 'src/schemas/state.schema';
import { Ulb } from 'src/schemas/ulb.schema';
import { User } from 'src/schemas/user/user.schema';
import {
  announcementStatus,
  audienceFilter,
  isAnnouncementWriter,
  seesAllAnnouncements,
  statusFilter,
} from './announcement-access.util';
import { announcementEndsAt } from './announcement-dates.util';
import { type AnnouncementErrors, parseAnnouncementInput } from './announcement-input.util';
import {
  ANNOUNCEMENT_INVALID_FIELDS,
  ANNOUNCEMENT_LIMITS,
  ANNOUNCEMENT_WRITE_FORBIDDEN,
  type AnnouncementStatus,
  LATEST_COUNT,
  NEW_FOR_MS,
} from './announcements.constants';
import type { ListAnnouncementsDto } from './announcements.dto';

/** The uploaded PDF, as multer (memory storage) hands it over. */
export interface UploadedPdf {
  buffer: Buffer;
  originalname: string;
  size: number;
}

export interface LatestAnnouncement {
  id: string;
  title: string;
  publishedAt: Date;
  isNew: boolean;
}

export interface StateViews {
  state: string;
  count: number;
}

export interface AnnouncementRow extends LatestAnnouncement {
  message: string;
  audience: AnnouncementAudience;
  roles: AnnouncementRole[];
  states: { id: string; name: string }[];
  status: AnnouncementStatus;
  expiryDate: string | null;
  /** The moment it stops (or stopped) showing. */
  endsAt: Date;
  withdrawnAt: Date | null;
  publishedBy: { name: string; designation: string };
  attachment: { name: string; size: number; url: string } | null;
  /** Writers only: States with at least one view, highest first. */
  viewsByState?: StateViews[];
}

type LeanAnnouncement = Announcement & { _id: Types.ObjectId };

const NEWEST_FIRST = { publishedAt: -1, _id: -1 } as const;

@Injectable()
export class AnnouncementsService {
  private readonly logger = new Logger(AnnouncementsService.name);

  constructor(
    @InjectModel(Announcement.name) private readonly announcementModel: Model<Announcement>,
    @InjectModel(AnnouncementView.name) private readonly viewModel: Model<AnnouncementView>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(State.name) private readonly stateModel: Model<State>,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<Ulb>,
    private readonly s3: S3Service,
    private readonly fileToken: FileTokenService,
  ) {}

  // ─── Read ───────────────────────────────────────────────────────────────────

  async latest(user: AuthUser): Promise<{ canWrite: boolean; items: LatestAnnouncement[] }> {
    const now = new Date();
    const stateId = await this.stateOf(user);
    const rows = await this.announcementModel
      .find(this.visibleTo(user, stateId, 'ACTIVE', now))
      .sort(NEWEST_FIRST)
      .limit(LATEST_COUNT)
      .select('title publishedAt')
      .lean<LeanAnnouncement[]>()
      .exec();

    await this.recordViews(rows, user, stateId);
    return { canWrite: isAnnouncementWriter(user), items: rows.map((a) => this.toLatest(a, now)) };
  }

  async list(query: ListAnnouncementsDto, user: AuthUser) {
    const now = new Date();
    const { limit, audience } = query;
    const seesAll = seesAllAnnouncements(user);
    const canWrite = isAnnouncementWriter(user);
    const stateId = await this.stateOf(user);
    const filter: FilterQuery<Announcement> = {
      $and: [this.visibleTo(user, stateId, seesAll ? query.status : 'ACTIVE', now), audience ? { audience } : {}],
    };
    const page = (query.open && (await this.pageOf(query.open, filter, limit))) || query.page;

    const [rows, total] = await Promise.all([
      this.announcementModel
        .find(filter)
        .sort(NEWEST_FIRST)
        .skip((page - 1) * limit)
        .limit(limit)
        .lean<LeanAnnouncement[]>()
        .exec(),
      this.announcementModel.countDocuments(filter).exec(),
    ]);

    await this.recordViews(rows, user, stateId);
    const views = canWrite ? await this.countViews(rows) : null;
    const stateNames = await this.stateNames([
      ...rows.flatMap((a) => a.states),
      ...(views ?? []).map((v) => v.stateId),
    ]);

    const items = rows.map((a): AnnouncementRow => {
      const row: AnnouncementRow = {
        ...this.toLatest(a, now),
        message: a.message,
        audience: a.audience,
        roles: a.roles,
        states: a.states
          .map((id) => ({ id: String(id), name: stateNames.get(String(id)) ?? 'Unknown State' }))
          .sort((x, y) => x.name.localeCompare(y.name)),
        status: announcementStatus(a, now),
        expiryDate: a.expiryDate,
        endsAt: a.endsAt,
        withdrawnAt: a.withdrawnAt,
        publishedBy: { name: a.publishedBy.name, designation: a.publishedBy.designation },
        attachment: a.attachment && {
          name: a.attachment.name,
          size: a.attachment.size,
          url: this.fileToken.signFileUrlForSession(a.attachment.key),
        },
      };
      if (views) {
        row.viewsByState = views
          .filter((v) => String(v.announcementId) === row.id)
          .map((v) => ({ state: stateNames.get(String(v.stateId)) ?? 'Unknown State', count: v.count }))
          .sort((x, y) => y.count - x.count || x.state.localeCompare(y.state));
      }
      return row;
    });

    return { canWrite, canFilterStatus: seesAll, items, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  // ─── Write (MoHUA Viewer) ───────────────────────────────────────────────────

  async publish(data: string, file: UploadedPdf | undefined, user: AuthUser): Promise<{ id: string }> {
    this.assertWriter(user);

    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      throw new BadRequestException('The form data could not be read.');
    }
    const publishedAt = new Date();
    const { value, errors } = parseAnnouncementInput(raw, publishedAt);
    const states = value.states.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
    if (states.length && !errors.states) {
      const known = await this.stateModel.countDocuments({ _id: { $in: states }, isActive: true }).exec();
      if (known !== states.length) errors.states = 'Select States from the list.';
    }
    // The first bytes, not the name: a renamed file is not a PDF.
    if (file && file.buffer?.subarray(0, 5).toString('latin1') !== '%PDF-') errors.file = 'Attach a PDF file.';
    else if (file && file.size > ANNOUNCEMENT_LIMITS.fileBytes) errors.file = 'The file is larger than 5 MB.';
    if (Object.keys(errors).length) throw this.invalidFields(errors);

    const publisher = await this.userModel.findById(user._id).select('name designation').lean().exec();
    if (!publisher) throw new ForbiddenException(ANNOUNCEMENT_WRITE_FORBIDDEN);

    const attachment = file ? await this.storeFile(file) : null;
    try {
      const saved = await this.announcementModel.create({
        title: value.title,
        message: value.message,
        audience: value.audience,
        roles: value.roles,
        states,
        publishedAt,
        expiryDate: value.expiryDate,
        endsAt: announcementEndsAt(publishedAt, value.expiryDate),
        attachment,
        publishedBy: {
          userId: new Types.ObjectId(user._id),
          name: publisher.name,
          designation: publisher.designation?.trim() ?? '',
        },
      });
      return { id: String(saved._id) };
    } catch (err) {
      if (attachment) await this.deleteFile(attachment.key);
      throw err;
    }
  }

  async withdraw(id: string, user: AuthUser): Promise<{ id: string }> {
    this.assertWriter(user);
    const _id = new Types.ObjectId(id);
    // Only the first withdrawal is recorded; a repeat changes nothing and still succeeds.
    const result = await this.announcementModel
      .updateOne(
        { _id, withdrawnAt: null },
        { $set: { withdrawnAt: new Date(), withdrawnBy: new Types.ObjectId(user._id) } },
      )
      .exec();
    if (!result.matchedCount && !(await this.announcementModel.exists({ _id }))) {
      throw new NotFoundException('This announcement was not found.');
    }
    return { id };
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  private visibleTo(
    user: AuthUser,
    stateId: Types.ObjectId | null,
    status: AnnouncementStatus | 'ALL',
    now: Date,
  ): FilterQuery<Announcement> {
    const byStatus = status === 'ALL' ? {} : statusFilter(status, now);
    return seesAllAnnouncements(user) ? byStatus : { ...byStatus, ...audienceFilter(user.role, stateId) };
  }

  /** The page of this list that holds the announcement, or null when the list does not have it. */
  private async pageOf(id: string, filter: FilterQuery<Announcement>, limit: number): Promise<number | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const _id = new Types.ObjectId(id);
    const target = await this.announcementModel
      .findOne({ $and: [filter, { _id }] })
      .select('publishedAt')
      .lean<LeanAnnouncement>()
      .exec();
    if (!target) return null;
    // Same order as NEWEST_FIRST.
    const { publishedAt } = target;
    const newer = { $or: [{ publishedAt: { $gt: publishedAt } }, { publishedAt, _id: { $gt: _id } }] };
    const before = await this.announcementModel.countDocuments({ $and: [filter, newer] }).exec();
    return Math.floor(before / limit) + 1;
  }

  /** The user's State; some ULB accounts only carry their ULB, so fall back to that ULB's State. */
  private async stateOf(user: AuthUser): Promise<Types.ObjectId | null> {
    if (seesAllAnnouncements(user)) return null;
    if (user.state) return new Types.ObjectId(String(user.state));
    if (!user.ulb) return null;
    const ulb = await this.ulbModel.findById(user.ulb).select('state').lean().exec();
    return ulb?.state ? new Types.ObjectId(String(ulb.state)) : null;
  }

  /** Counts these announcements as seen, once per user. MoHUA and users with no State have `stateId` null. */
  private async recordViews(
    rows: { _id: Types.ObjectId }[],
    user: AuthUser,
    stateId: Types.ObjectId | null,
  ): Promise<void> {
    if (!stateId || !rows.length) return;
    const userId = new Types.ObjectId(user._id);
    try {
      await this.viewModel.bulkWrite(
        rows.map(({ _id }) => ({
          updateOne: {
            filter: { announcementId: _id, userId },
            update: { $setOnInsert: { stateId, createdAt: new Date() } },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    } catch (err) {
      // 11000: two requests of the same user raced and the other one counted the view.
      if ((err as { code?: unknown }).code === 11000) return;
      // A missed count must not hide the announcements.
      this.logger.error(`Announcement views were not saved: ${String(err)}`);
    }
  }

  private countViews(
    rows: { _id: Types.ObjectId }[],
  ): Promise<{ announcementId: Types.ObjectId; stateId: Types.ObjectId; count: number }[]> {
    return this.viewModel
      .aggregate<{
        announcementId: Types.ObjectId;
        stateId: Types.ObjectId;
        count: number;
      }>([
        { $match: { announcementId: { $in: rows.map((a) => a._id) } } },
        { $group: { _id: { a: '$announcementId', s: '$stateId' }, count: { $sum: 1 } } },
        { $project: { _id: 0, announcementId: '$_id.a', stateId: '$_id.s', count: 1 } },
      ])
      .exec();
  }

  private async stateNames(ids: Types.ObjectId[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const states = await this.stateModel
      .find({ _id: { $in: ids } })
      .select('name')
      .lean<{ _id: Types.ObjectId; name: string }[]>()
      .exec();
    return new Map(states.map((s) => [String(s._id), s.name]));
  }

  private toLatest(a: LeanAnnouncement, now: Date): LatestAnnouncement {
    return {
      id: String(a._id),
      title: a.title,
      publishedAt: a.publishedAt,
      isNew: now.getTime() - a.publishedAt.getTime() < NEW_FOR_MS,
    };
  }

  private assertWriter(user: AuthUser): void {
    if (!isAnnouncementWriter(user)) throw new ForbiddenException(ANNOUNCEMENT_WRITE_FORBIDDEN);
  }

  private invalidFields(errors: AnnouncementErrors): BadRequestException {
    return new BadRequestException({
      message: Object.values(errors)[0],
      code: ANNOUNCEMENT_INVALID_FIELDS,
      data: { errors },
    });
  }

  /** Private in S3. The key ends in the file's own name, which is what a download is called. */
  private async storeFile(file: UploadedPdf): Promise<AnnouncementFile> {
    // multer reads the name as latin1; browsers send UTF-8.
    const original = Buffer.from(file.originalname || '', 'latin1').toString('utf8');
    const base = sanitizeFilename(original.replace(/\.pdf$/i, '')).slice(0, 100) || 'announcement';
    const name = `${base}.pdf`;
    const key = `announcements/${randomUUID()}/${name}`;
    await this.s3.uploadPrivate(key, file.buffer, 'application/pdf');
    return { key, name, size: file.size };
  }

  private async deleteFile(key: string): Promise<void> {
    await this.s3.deleteObject(key).catch((err: unknown) => {
      this.logger.error(`Unused announcement file ${key} could not be deleted: ${String(err)}`);
    });
  }
}
