import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

@Schema({ timestamps: { createdAt: 'createdAt', updatedAt: 'modifiedAt' } })
export class Year {
  @Prop({ type: String, unique: true, index: 1, required: true })
  year: string;

  @Prop({ type: Boolean, index: 1, default: true })
  isActive: boolean;

  /**
   * 16th FC year picker switch (see isXvifcYearOpen). Missing = the default (only 2026-27 open). No default value, so
   * nothing writes it; set it by hand to open a later year.
   */
  @Prop({ type: Boolean })
  xvifcOpen?: boolean;
}

export type YearDocument = Year & Document;
export const YearSchema = SchemaFactory.createForClass(Year);
