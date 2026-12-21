import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { XviFcController } from './xvi-fc.controller';
import { XviFcService } from './xvi-fc.service';
import { UlbStateConditionsService } from './ulb-state-conditions.service';
import { AnnualAccountsModule } from './ulb/annual_accounts/annual_accounts.module';
import { DurModule } from './ulb/dur/dur.module';
import { SfcStatusModule } from './state/sfc-status/sfc-status.module';
import { GtcModule } from './state/gtc/gtc.module';
import { StateProfileModule } from './state/state-profile/state-profile.module';
import { ElectedUrbanLocalBodiesModule } from './state/elected-urban-local-bodies/elected-urban-local-bodies.module';
import { GrantAllocation, GrantAllocationSchema } from '../../schemas/xvi-fc/grant-allocation.schema';
import { State, StateSchema } from '../../schemas/state.schema';
import { Year, YearSchema } from '../../schemas/year.schema';
import { Ulb, UlbSchema } from '../../schemas/ulb.schema';
import { SideMenu, SideMenuSchema } from '../../schemas/side-menu.schema';
import { XviFcCacheService } from './cache/xvi-fc-cache.service';
import { XviFcCacheInterceptor } from './cache/xvi-fc-cache.interceptor';
import { SideMenuModule } from './side-menu/side-menu.module';
import { FormJsonModule } from '../../master/form-json/form-json.module';
import { AdminActionPinService } from './common/services/admin-action-pin.service';
import { FormJsonConfigModule } from '../../master/form-json-config/form-json-config.module';
import { UnspentBalanceDisclosureModule } from './ulb/unspent-balance-disclosure/unspent-balance-disclosure.module';
import { BankAccountModule } from './ulb/bank-account/bank-account.module';
import { BudgetDocumentModule } from './ulb/budget-document/budget-document.module';
import { XviFcAnnualAccount, XviFcAnnualAccountSchema } from '../../schemas/xvi-fc/annual-account.schema';
import {
  XviFcUnspentBalanceDisclosure,
  XviFcUnspentBalanceDisclosureSchema,
} from '../../schemas/xvi-fc/unspent-balance-disclosure.schema';
import { DevolutionFormulaModule } from './state/devolution-formula/devolution-formula.module';
import { XviFcBankAccount, XviFcBankAccountSchema } from '../../schemas/xvi-fc/ulb/xvi-fc-bank-account.schema';
import { SlbForm, SlbFormSchema } from '../../schemas/xvi-fc/ulb/slb-form.schema';
import { XviFcDur, XviFcDurSchema } from '../../schemas/xvi-fc/dur.schema';
import { XviFcSfcStatus, XviFcSfcStatusSchema } from '../../schemas/xvi-fc/state/sfc-status.schema';
import { XviFcGtc, XviFcGtcSchema } from '../../schemas/xvi-fc/state/gtc-form.schema';
import {
  ElectedUrbanLocalBodiesForm,
  ElectedUrbanLocalBodiesFormSchema,
} from '../../schemas/xvi-fc/state/elected-urban-local-bodies-form.schema';
import {
  ElectedUrbanLocalBodiesRow,
  ElectedUrbanLocalBodiesRowSchema,
} from '../../schemas/xvi-fc/state/elected-urban-local-bodies-row.schema';
import {
  DevolutionFormulaForm,
  DevolutionFormulaFormSchema,
} from '../../schemas/xvi-fc/state/devolution-formula-form.schema';
import {
  DevolutionFormulaRow,
  DevolutionFormulaRowSchema,
} from '../../schemas/xvi-fc/state/devolution-formula-row.schema';
import {
  XviFcUnspentStateForm,
  XviFcUnspentStateFormSchema,
} from '../../schemas/xvi-fc/state/fc-unspent-state-form.schema';
import {
  XviFcUnspentStateFormRow,
  XviFcUnspentStateFormRowSchema,
} from '../../schemas/xvi-fc/state/fc-unspent-state-form-row.schema';
import { FcUnspentDeclarationModule } from './state/fc-unspent-declaration/fc-unspent-declaration.module';
import { FcUnspentMohuaReviewModule } from './mohua/fc-unspent-declaration/fc-unspent-mohua-review.module';
import { FcUnspentPmuReviewModule } from './pmu/fc-unspent-declaration/fc-unspent-pmu-review.module';
import { ElectedUrbanLocalBodiesPmuReviewModule } from './pmu/elected-urban-local-bodies/elected-urban-local-bodies-pmu-review.module';
import { SfcStatusPmuReviewModule } from './pmu/sfc-status/sfc-status-pmu-review.module';
import { GtcPmuReviewModule } from './pmu/gtc/gtc-pmu-review.module';
import { DevolutionFormulaPmuReviewModule } from './pmu/devolution-formula/devolution-formula-pmu-review.module';
import { PmuUndoModule } from './pmu/undo/pmu-undo.module';
import { UlbFormsPmuModule } from './pmu/ulb-forms/ulb-forms-pmu.module';
import { StateDashboardModule } from './state/dashboard/state-dashboard.module';
import { StateNotificationsModule } from './state/notifications/state-notifications.module';
import { SlbModule } from './ulb/slb/slb.module';
import { ClaimLetterModule } from './state/claim-letter/claim-letter.module';
import { RequestExemptionModule } from './state/request-exemption/request-exemption.module';
import { RequestExemptionMohuaModule } from './mohua/request-exemption/request-exemption-mohua.module';
import { MohuaOverviewModule } from './mohua/overview/mohua-overview.module';
import { MohuaClaimLettersModule } from './mohua/claim-letters/mohua-claim-letters.module';
import { MohuaOmModule } from './mohua/om/om.module';
import { UlbEligibilityModule } from '../ulb-eligibility/ulb-eligibility.module';
import { RemindersModule } from './common/reminders/reminders.module';
import { XviFcCommonModule } from './common/xvi-fc-common.module';
import { StateFormHistoryModule } from './common/form-history/state-form-history.module';
import { AdminFormActionsModule } from './admin/form-actions/admin-form-actions.module';
import { AdminWorkflowModule } from './common/admin-workflow/admin-workflow.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: GrantAllocation.name, schema: GrantAllocationSchema },
      { name: State.name, schema: StateSchema },
      { name: Year.name, schema: YearSchema },
      { name: Ulb.name, schema: UlbSchema },
      { name: SideMenu.name, schema: SideMenuSchema },
      { name: XviFcAnnualAccount.name, schema: XviFcAnnualAccountSchema },
      { name: XviFcUnspentBalanceDisclosure.name, schema: XviFcUnspentBalanceDisclosureSchema },
      { name: XviFcBankAccount.name, schema: XviFcBankAccountSchema },
      { name: SlbForm.name, schema: SlbFormSchema },
      { name: XviFcDur.name, schema: XviFcDurSchema },
      { name: XviFcSfcStatus.name, schema: XviFcSfcStatusSchema },
      // GTC: only its status, for UlbStateConditionsService's "all 5 State forms approved" gate.
      { name: XviFcGtc.name, schema: XviFcGtcSchema },
      { name: ElectedUrbanLocalBodiesForm.name, schema: ElectedUrbanLocalBodiesFormSchema },
      { name: ElectedUrbanLocalBodiesRow.name, schema: ElectedUrbanLocalBodiesRowSchema },
      { name: DevolutionFormulaForm.name, schema: DevolutionFormulaFormSchema },
      { name: DevolutionFormulaRow.name, schema: DevolutionFormulaRowSchema },
      { name: XviFcUnspentStateForm.name, schema: XviFcUnspentStateFormSchema },
      { name: XviFcUnspentStateFormRow.name, schema: XviFcUnspentStateFormRowSchema },
    ]),
    AnnualAccountsModule,
    DurModule,
    SfcStatusModule,
    GtcModule,
    StateProfileModule,
    forwardRef(() => ElectedUrbanLocalBodiesModule),
    SideMenuModule,
    FormJsonModule,
    FormJsonConfigModule,
    UnspentBalanceDisclosureModule,
    BankAccountModule,
    BudgetDocumentModule,
    forwardRef(() => DevolutionFormulaModule),
    FcUnspentDeclarationModule,
    FcUnspentMohuaReviewModule,
    FcUnspentPmuReviewModule,
    ElectedUrbanLocalBodiesPmuReviewModule,
    SfcStatusPmuReviewModule,
    GtcPmuReviewModule,
    DevolutionFormulaPmuReviewModule,
    PmuUndoModule,
    UlbFormsPmuModule,
    StateDashboardModule,
    StateNotificationsModule,
    SlbModule,
    ClaimLetterModule,
    RequestExemptionModule,
    RequestExemptionMohuaModule,
    MohuaOverviewModule,
    MohuaClaimLettersModule,
    MohuaOmModule,
    UlbEligibilityModule,
    RemindersModule,
    XviFcCommonModule,
    StateFormHistoryModule,
    AdminFormActionsModule,
    AdminWorkflowModule,
  ],
  controllers: [XviFcController],
  providers: [XviFcService, UlbStateConditionsService, XviFcCacheService, XviFcCacheInterceptor, AdminActionPinService],
  exports: [XviFcService, XviFcCacheService, XviFcCacheInterceptor],
})
export class XviFcModule {}
