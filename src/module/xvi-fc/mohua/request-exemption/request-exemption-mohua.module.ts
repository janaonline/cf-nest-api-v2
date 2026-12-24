import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { FormJsonModule } from 'src/master/form-json/form-json.module';
import {
  XviFcEligibilityExemption,
  XviFcEligibilityExemptionSchema,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption.schema';
import {
  XviFcEligibilityExemptionFormLog,
  XviFcEligibilityExemptionFormLogSchema,
} from 'src/schemas/xvi-fc/state/xvi-fc-eligibility-exemption-form-log.schema';
import { XviFcAnnualAccount, XviFcAnnualAccountSchema } from 'src/schemas/xvi-fc/annual-account.schema';
import { XviFcSfcStatus, XviFcSfcStatusSchema } from 'src/schemas/xvi-fc/state/sfc-status.schema';
import {
  ElectedUrbanLocalBodiesForm,
  ElectedUrbanLocalBodiesFormSchema,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import {
  ElectedUrbanLocalBodiesRow,
  ElectedUrbanLocalBodiesRowSchema,
} from 'src/schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import { XviFcDur, XviFcDurSchema } from 'src/schemas/xvi-fc/dur.schema';
import { SlbForm, SlbFormSchema } from 'src/schemas/xvi-fc/ulb/slb-form.schema';
import { XviFcBankAccount, XviFcBankAccountSchema } from 'src/schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import {
  XviFcUnspentStateFormRow,
  XviFcUnspentStateFormRowSchema,
} from 'src/schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import { RequestExemptionFormJsonConfigService } from 'src/module/xvi-fc/state/request-exemption/services/form-json/request-exemption-form-json.service';
import { ExemptionRequestDetailsService } from './exemption-request-details.service';
import { RequestExemptionMohuaController } from './request-exemption-mohua.controller';
import { RequestExemptionMohuaService } from './request-exemption-mohua.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: XviFcEligibilityExemption.name, schema: XviFcEligibilityExemptionSchema },
      { name: XviFcEligibilityExemptionFormLog.name, schema: XviFcEligibilityExemptionFormLogSchema },
      { name: XviFcAnnualAccount.name, schema: XviFcAnnualAccountSchema },
      { name: XviFcSfcStatus.name, schema: XviFcSfcStatusSchema },
      { name: ElectedUrbanLocalBodiesForm.name, schema: ElectedUrbanLocalBodiesFormSchema },
      { name: ElectedUrbanLocalBodiesRow.name, schema: ElectedUrbanLocalBodiesRowSchema },
      // Read-only, for the DUR / SLB / PFMS / FC Unspent checks before approving.
      { name: XviFcDur.name, schema: XviFcDurSchema },
      { name: SlbForm.name, schema: SlbFormSchema },
      { name: XviFcBankAccount.name, schema: XviFcBankAccountSchema },
      { name: XviFcUnspentStateFormRow.name, schema: XviFcUnspentStateFormRowSchema },
    ]),
    FormJsonModule,
  ],
  controllers: [RequestExemptionMohuaController],
  providers: [RequestExemptionMohuaService, RequestExemptionFormJsonConfigService, ExemptionRequestDetailsService],
  // The SO's claim letter decision approves / rejects the exemptions its ULBs relied on through this service;
  // the claim letter review and the ULB Eligibility page show the requests through the details service.
  exports: [RequestExemptionMohuaService, ExemptionRequestDetailsService],
})
export class RequestExemptionMohuaModule {}
