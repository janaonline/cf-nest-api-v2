import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  XviFcBankAccount,
  XviFcBankAccountSchema,
} from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import {
  XviFcBankAccountFormLog,
  XviFcBankAccountFormLogSchema,
} from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account-form-log.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { Adc, AdcSchema } from 'src/schemas/adc.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import { Year, YearSchema } from 'src/schemas/year.schema';
import { S3Module } from 'src/core/s3/s3.module';
import { S3Service } from 'src/core/s3/s3.service';
import { UlbEligibilityModule } from 'src/module/ulb-eligibility/ulb-eligibility.module';
import { FormJsonModule } from 'src/master/form-json/form-json.module';
import { FormJsonConfigModule } from 'src/master/form-json-config/form-json-config.module';
import { RemindersModule } from '../../common/reminders/reminders.module';
import { XviFcCommonModule } from '../../common/xvi-fc-common.module';
import { BankAccountController } from './bank-account.controller';
import { BankAccountService } from './bank-account.service';
import { BankAccountWorkflowAdapter } from './bank-account-workflow.adapter';

@Module({
  imports: [
    MongooseModule.forFeature([
      {
        name: XviFcBankAccount.name,
        schema: XviFcBankAccountSchema,
      },
      {
        name: XviFcBankAccountFormLog.name,
        schema: XviFcBankAccountFormLogSchema,
      },
      { name: Ulb.name, schema: UlbSchema },
      { name: Adc.name, schema: AdcSchema },
      { name: User.name, schema: UserSchema },
      { name: Year.name, schema: YearSchema },
    ]),
    S3Module,
    UlbEligibilityModule,
    FormJsonModule,
    FormJsonConfigModule,
    RemindersModule,
    XviFcCommonModule,
  ],
  controllers: [BankAccountController],
  providers: [BankAccountService, S3Service, BankAccountWorkflowAdapter],
  exports: [BankAccountService, BankAccountWorkflowAdapter],
})
export class BankAccountModule {}
