import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional } from 'class-validator';
import { STATE_FORM_HISTORY_INSTALLMENTS } from '../state-form-history.constants';
import { FormHistoryPageQueryDto } from './form-history-page-query.dto';

export class GetStateFormHistoryQueryDto extends FormHistoryPageQueryDto {
  /** Only meaningful (and required) for installment-scoped forms (GTC, Devolution Formula); ignored otherwise. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn(STATE_FORM_HISTORY_INSTALLMENTS)
  installment?: number;
}
