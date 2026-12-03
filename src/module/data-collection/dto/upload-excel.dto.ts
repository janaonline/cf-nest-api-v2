import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { DATA_COLLECTION_PERIOD_VALUES, type DataCollectionPeriod } from '../constant';

/** Form fields sent with the uploaded file (multipart/form-data). */
export class UploadExcelDto {
  @ApiProperty({
    enum: DATA_COLLECTION_PERIOD_VALUES,
    description: 'Year-to-date period the file covers: Q1 (Apr–Jun), Q2 (Apr–Sep), Q3 (Apr–Dec), ANNUAL (Apr–Mar).',
  })
  @IsIn(DATA_COLLECTION_PERIOD_VALUES, {
    message: `period must be one of ${DATA_COLLECTION_PERIOD_VALUES.join(', ')}.`,
  })
  period!: DataCollectionPeriod;
}
