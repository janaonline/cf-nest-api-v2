import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

/** One row per (announcement, user); the unique index is what makes each user count once. */
@Schema({ collection: 'announcement_views', versionKey: false })
export class AnnouncementView {
  @Prop({ type: Types.ObjectId, ref: 'Announcement', required: true })
  announcementId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  userId!: Types.ObjectId;

  /** The user's State when they first saw it. */
  @Prop({ type: Types.ObjectId, ref: 'State', required: true })
  stateId!: Types.ObjectId;

  @Prop({ type: Date, required: true, default: Date.now })
  createdAt!: Date;
}

export type AnnouncementViewDocument = HydratedDocument<AnnouncementView>;
export const AnnouncementViewSchema = SchemaFactory.createForClass(AnnouncementView);
AnnouncementViewSchema.index({ announcementId: 1, userId: 1 }, { unique: true });
