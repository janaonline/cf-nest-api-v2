import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { FormJsonModule } from 'src/master/form-json/form-json.module';
import { UlbEligibilityModule } from 'src/module/ulb-eligibility/ulb-eligibility.module';
import { ULB_FORM_WORKFLOW_ADAPTERS } from 'src/module/xvi-fc/common/ulb-form-workflow/ulb-form-workflow.types';
import { XviFcCommonModule } from 'src/module/xvi-fc/common/xvi-fc-common.module';
import {
  ANNUAL_ACCOUNT_WORKFLOW_ADAPTERS,
  type AnnualAccountWorkflowAdapter,
} from 'src/module/xvi-fc/ulb/annual_accounts/annual-account-workflow.adapter';
import { AnnualAccountsModule } from 'src/module/xvi-fc/ulb/annual_accounts/annual_accounts.module';
import { BankAccountWorkflowAdapter } from 'src/module/xvi-fc/ulb/bank-account/bank-account-workflow.adapter';
import { BankAccountModule } from 'src/module/xvi-fc/ulb/bank-account/bank-account.module';
import { DurWorkflowAdapter } from 'src/module/xvi-fc/ulb/dur/dur-workflow.adapter';
import { DurModule } from 'src/module/xvi-fc/ulb/dur/dur.module';
import { State, StateSchema } from 'src/schemas/state.schema';
import { Ulb, UlbSchema } from 'src/schemas/ulb.schema';
import { User, UserSchema } from 'src/schemas/user/user.schema';
import {
  XviFcEligibilityExemption,
  XviFcEligibilityExemptionSchema,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import { UlbFormsPmuController } from './ulb-forms-pmu.controller';
import { UlbFormsPmuService } from './services/ulb-forms-pmu.service';
import { UlbFormsPmuWorklistService } from './services/ulb-forms-pmu-worklist.service';

/** PMU review of ULB forms. A form joins by exporting its workflow adapter and adding it to the factory below. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: State.name, schema: StateSchema },
      { name: Ulb.name, schema: UlbSchema },
      { name: User.name, schema: UserSchema },
      { name: XviFcEligibilityExemption.name, schema: XviFcEligibilityExemptionSchema },
    ]),
    XviFcCommonModule,
    FormJsonModule,
    UlbEligibilityModule,
    AnnualAccountsModule,
    BankAccountModule,
    DurModule,
  ],
  controllers: [UlbFormsPmuController],
  providers: [
    UlbFormsPmuService,
    UlbFormsPmuWorklistService,
    {
      provide: ULB_FORM_WORKFLOW_ADAPTERS,
      useFactory: (aa: AnnualAccountWorkflowAdapter[], bank: BankAccountWorkflowAdapter, dur: DurWorkflowAdapter) => [
        ...aa,
        bank,
        dur,
      ],
      inject: [ANNUAL_ACCOUNT_WORKFLOW_ADAPTERS, BankAccountWorkflowAdapter, DurWorkflowAdapter],
    },
  ],
})
export class UlbFormsPmuModule {}
