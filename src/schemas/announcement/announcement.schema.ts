import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export const ANNOUNCEMENT_AUDIENCES = ['EVERYONE', 'ROLES', 'STATES'] as const;
export type AnnouncementAudience = (typeof ANNOUNCEMENT_AUDIENCES)[number];

/** The roles MoHUA can pick under "Selected roles". PARTNER is shown as "Institutional", STATE as "State DMA". */
export const ANNOUNCEMENT_ROLES = ['ULB', 'STATE', 'PARTNER'] as const;
export type AnnouncementRole = (typeof ANNOUNCEMENT_ROLES)[number];

/** A PDF stored privately in S3. */
@Schema({ _id: false })
export class AnnouncementFile {
  @Prop({ type: String, required: true })
  key!: string;

  @Prop({ type: String, required: true })
  name!: string;

  @Prop({ type: Number, required: true })
  size!: number;
}
const AnnouncementFileSchema = SchemaFactory.createForClass(AnnouncementFile);

/** Copied from the user at publish time, so it stays after that person leaves the MoHUA team. */
@Schema({ _id: false })
export class AnnouncementPublisher {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId!: Types.ObjectId;

  @Prop({ type: String, required: true })
  name!: string;

  @Prop({ type: String, default: '' })
  designation!: string;
}
const AnnouncementPublisherSchema = SchemaFactory.createForClass(AnnouncementPublisher);

/** A MoHUA announcement (TS-1458). Never edited after publishing; it can only be withdrawn. */
@Schema({ collection: 'announcements', timestamps: true })
export class Announcement {
  @Prop({ type: String, required: true })
  title!: string;

  /** Plain text. */
  @Prop({ type: String, required: true })
  message!: string;

  @Prop({ type: String, enum: ANNOUNCEMENT_AUDIENCES, required: true })
  audience!: AnnouncementAudience;

  /** Set only when `audience` is ROLES. */
  @Prop({ type: [String], enum: ANNOUNCEMENT_ROLES, default: [] })
  roles!: AnnouncementRole[];

  /** Set only when `audience` is STATES. */
  @Prop({ type: [{ type: Types.ObjectId, ref: 'State' }], default: [] })
  states!: Types.ObjectId[];

  @Prop({ type: Date, required: true })
  publishedAt!: Date;

  /** Last day it shows (YYYY-MM-DD, Indian calendar day), or null for "No expiry date". */
  @Prop({ type: String, default: null })
  expiryDate!: string | null;

  /**
   * The moment it stops showing, fixed at publish: the start of the day after `expiryDate`, or of the day 3
   * months after publishing when there is no expiry date. Reads compare it with now, so no job expires it.
   */
  @Prop({ type: Date, required: true })
  endsAt!: Date;

  @Prop({ type: AnnouncementFileSchema, default: null })
  attachment!: AnnouncementFile | null;

  @Prop({ type: AnnouncementPublisherSchema, required: true })
  publishedBy!: AnnouncementPublisher;

  @Prop({ type: Date, default: null })
  withdrawnAt!: Date | null;

  @Prop({ type: Types.ObjectId, ref: 'User', default: null })
  withdrawnBy!: Types.ObjectId | null;
}

export type AnnouncementDocument = HydratedDocument<Announcement>;
export const AnnouncementSchema = SchemaFactory.createForClass(Announcement);
AnnouncementSchema.index({ publishedAt: -1, _id: -1 });
AnnouncementSchema.index({ endsAt: 1 });
