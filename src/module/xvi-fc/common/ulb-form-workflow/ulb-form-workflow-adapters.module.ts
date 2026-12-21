import { Module } from '@nestjs/common';
import {
  ANNUAL_ACCOUNT_WORKFLOW_ADAPTERS,
  type AnnualAccountWorkflowAdapter,
} from '../../ulb/annual_accounts/annual-account-workflow.adapter';
import { AnnualAccountsModule } from '../../ulb/annual_accounts/annual_accounts.module';
import { BankAccountWorkflowAdapter } from '../../ulb/bank-account/bank-account-workflow.adapter';
import { BankAccountModule } from '../../ulb/bank-account/bank-account.module';
import { DurWorkflowAdapter } from '../../ulb/dur/dur-workflow.adapter';
import { DurModule } from '../../ulb/dur/dur.module';
import { ULB_FORM_WORKFLOW_ADAPTERS } from './ulb-form-workflow.types';

/** The registered ULB form adapters. A form joins by exporting its adapter and adding it to the factory below.
 *  Kept out of XviFcCommonModule: the form modules import that one. */
@Module({
  imports: [AnnualAccountsModule, BankAccountModule, DurModule],
  providers: [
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
  exports: [ULB_FORM_WORKFLOW_ADAPTERS],
})
export class UlbFormWorkflowAdaptersModule {}
