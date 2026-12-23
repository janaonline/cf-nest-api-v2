import { PipelineStage, Types } from 'mongoose';
import { QueryResourcesSectionDto } from './dto/query-resources-section.dto';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { YEARS } from 'src/shared/constants/years.constant';
import { popCatQuerySwitch } from 'src/shared/utils/mongo-query.utils';
const ANNUAL_ACCOUNTS_DOCS = [
  {
    name: 'Balance Sheet',
    dbKey: 'bal_sheet',
  },
  {
    name: 'Schedules To Balance Sheet',
    dbKey: 'bal_sheet_schedules',
  },
  {
    name: 'Income And Expenditure',
    dbKey: 'inc_exp',
  },
  {
    name: 'Schedules To Income And Expenditure',
    dbKey: 'inc_exp_schedules',
  },
  {
    name: 'Cash Flow Statement',
    dbKey: 'cash_flow',
  },
];
// XVI FC documents, in the order they are listed. The Node API keeps the same list for the file popup.
const XVIFC_ANNUAL_ACCOUNTS_DOCS = [
  { name: 'Balance Sheet', docId: 'balance-sheet' },
  { name: 'Schedules To Balance Sheet', docId: 'balance-sheet-schedules' },
  { name: 'Income And Expenditure', docId: 'income-expenditure' },
  { name: 'Schedules To Income And Expenditure', docId: 'income-statement-schedules' },
  { name: 'Cash Flow Statement', docId: 'cash-flow' },
  { name: 'Auditor Report', docId: 'auditors-report' },
  { name: 'Receipts And Payments Statement', docId: 'receipts-and-payments-statement' },
  { name: 'Notes To Accounts', docId: 'notes-to-accounts' },
];
// XVI FC statuses whose files are public.
const XVIFC_PUBLIC_STATUS_IDS = [FORM_STATUS.UNDER_REVIEW_BY_MOHUA, FORM_STATUS.SUBMISSION_ACKNOWLEDGED_BY_MOHUA];
// First design year of the XVI FC. Budgets of earlier years are public without an OM.
const XVIFC_FIRST_DESIGN_YEAR = '2026-27';
const ALLOWED_STATUS = [
  {
    status: 'APPROVED',
    actionTakenByRole: 'STATE',
  },
  {
    status: 'APPROVED',
    actionTakenByRole: 'MoHUA',
  },
  {
    status: 'PENDING',
    actionTakenByRole: 'MoHUA',
  },
  { currentFormStatus: { $in: [4, 6] } },
];

/**
 * ------------------------------------------------------------------
 * Helper: Create pipeline/ query for getRawFiles1920Onwards()
 * ------------------------------------------------------------------
 * */
export const getRawFiles1920OnwardsPipeline = (query: QueryResourcesSectionDto) => {
  const { year, auditType } = query;
  const yearId = year ? YEARS[year] : '606aaf854dff55e6c075d219';

  // Filters on Ulbs collection
  const matchCondition1 = getUlbMatchCondition(query);

  // Filters on AnnualAccounts collection.
  const matchCondition2 = {
    $expr: { $eq: ['$ulb', '$$ulbId'] },
    $or: ALLOWED_STATUS,
  };
  if (yearId) matchCondition2[`${auditType}.year`] = new Types.ObjectId(yearId);

  return [
    {
      $addFields: {
        popCat: popCatQuerySwitch('$population'),
      },
    },
    { $match: matchCondition1 },
    {
      $lookup: {
        from: 'states',
        localField: 'state',
        foreignField: '_id',
        as: 'stateData',
      },
    },
    {
      $lookup: {
        from: 'annualaccountdatas',
        let: { ulbId: '$_id' },
        pipeline: [{ $match: matchCondition2 }],
        as: 'annualaccountdata',
      },
    },
    {
      $unwind: {
        path: '$annualaccountdata',
        preserveNullAndEmptyArrays: false,
      },
    },
    {
      $project: {
        ulbId: '$_id',
        ulbName: '$name',
        state: 1,
        stateName: { $arrayElemAt: ['$stateData.name', 0] },
        auditType: auditType,
        year: year,
        files: ANNUAL_ACCOUNTS_DOCS.map((o) => ({
          name: o.name,
          url: `$annualaccountdata.${auditType}.provisional_data.${o.dbKey}.pdf.url`,
        })),
      },
    },
    // { $count: "count" }
  ];
};

/**
 * ------------------------------------------------------------------
 * Helper: ULBs whose XVI FC data is public, i.e. MoHUA has generated the OM that covers them.
 * Run on the OmUlb collection. Returns one item per design year. The Node API has the same rule.
 * ------------------------------------------------------------------
 * */
export interface PublicUlbs {
  /** Design year. */
  _id: Types.ObjectId;
  ulbs: Types.ObjectId[];
}

export const getPublicUlbsPipeline = ({ ulb, state }: QueryResourcesSectionDto): PipelineStage[] => [
  {
    $match: {
      om: { $ne: null },
      ...(ulb ? { ulbId: new Types.ObjectId(ulb) } : { state: new Types.ObjectId(state) }),
    },
  },
  { $group: { _id: '$year', ulbs: { $addToSet: '$ulbId' } } },
];

/**
 * ------------------------------------------------------------------
 * Helper: XVI FC annual accounts for getRawFiles1920Onwards(). Run on the Ulbs collection.
 * The year filter is the accounts year (yearId), not the design year. Needs at least one item in publicUlbs.
 * ------------------------------------------------------------------
 * */
export const getXviFcFilesPipeline = (query: QueryResourcesSectionDto, publicUlbs: PublicUlbs[]): PipelineStage[] => {
  const { year, auditType } = query;

  const fileUrl = (docId: string) => ({
    $first: {
      $map: {
        input: { $filter: { input: '$account.documents', as: 'doc', cond: { $eq: ['$$doc.docId', docId] } } },
        as: 'doc',
        in: '$$doc.currentUpload.file.path',
      },
    },
  });

  return [
    { $addFields: { popCat: popCatQuerySwitch('$population') } },
    { $match: getUlbMatchCondition(query) },
    {
      $lookup: {
        from: 'xvifc_annualaccounts',
        let: { ulbId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: { $eq: ['$ulb', '$$ulbId'] },
              yearId: new Types.ObjectId(YEARS[year]),
              sectionType: auditType.toLowerCase(),
              form_status_id: { $in: XVIFC_PUBLIC_STATUS_IDS },
              documents: {
                $elemMatch: { docId: 'balance-sheet', 'currentUpload.file.path': { $nin: [null, ''] } },
              },
            },
          },
          { $project: { design_year: 1, 'documents.docId': 1, 'documents.currentUpload.file.path': 1 } },
        ],
        as: 'account',
      },
    },
    { $unwind: '$account' },
    { $match: { $or: publicUlbs.map(({ _id, ulbs }) => ({ 'account.design_year': _id, _id: { $in: ulbs } })) } },
    { $lookup: { from: 'states', localField: 'state', foreignField: '_id', as: 'stateData' } },
    {
      $project: {
        ulbId: '$_id',
        ulbName: '$name',
        state: 1,
        stateName: { $arrayElemAt: ['$stateData.name', 0] },
        auditType,
        year,
        // Optional documents may be missing, so drop entries without a file.
        files: {
          $filter: {
            input: XVIFC_ANNUAL_ACCOUNTS_DOCS.map(({ name, docId }) => ({ name, url: fileUrl(docId) })),
            as: 'file',
            cond: { $gt: ['$$file.url', ''] },
          },
        },
      },
    },
  ];
};

// Helper: Create matchCondition object - Ulbs collection.
const getUlbMatchCondition = (query: QueryResourcesSectionDto) => {
  const { ulb, state, ulbType, popCat } = query;
  const condition = {
    isActive: true,
    isPublish: true,
  };
  if (ulb) {
    const ulbIds = [new Types.ObjectId(ulb)];
    // const ulbIds = [new Types.ObjectId('5dcfca53df6f59198c4ac3d5'), new Types.ObjectId('5fa24660072dab780a6f1395')];
    condition['_id'] = { $in: ulbIds };
  }
  if (state) condition['state'] = new Types.ObjectId(state);
  if (ulbType) condition['ulbType'] = new Types.ObjectId(ulbType);
  if (popCat) condition['popCat'] = popCat;
  return condition;
};

/**
 * ------------------------------------------------------------------
 * Helper: Create pipeline/ query for getRawFilesBefore1920()
 * ------------------------------------------------------------------
 * */
export const getRawFilesBefore1920Pipeline = (query: QueryResourcesSectionDto) => {
  const { year, auditType, ulb, state, ulbType, popCat } = query;
  const yearKey = year.replace('-', '_');

  const matchCondition1 = {};
  if (ulb) {
    const ulbIds = [new Types.ObjectId(ulb)];
    // const ulbIds = [new Types.ObjectId('5e7dacbe3e4f276f2f26eeed'), new Types.ObjectId('5dd24728437ba31f7eb42e7e')];
    matchCondition1['ulb'] = { $in: ulbIds };
  }
  if (state) matchCondition1['state'] = new Types.ObjectId(state);

  const matchCondition2 = {
    fileUrl: { $ne: null },
    'ulbData.isPublish': true,
    'ulbData.isActive': true,
  };

  if (popCat) matchCondition2['popCat'] = popCat;
  if (ulbType) matchCondition2['ulbData.ulbType'] = new Types.ObjectId(ulbType);

  return [
    { $match: matchCondition1 },
    {
      $addFields: {
        fileUrl: {
          $arrayElemAt: [`$documents.financial_year_${yearKey}.pdf.url`, 0],
        },
      },
    },
    {
      $lookup: {
        from: 'ulbs',
        localField: 'ulb',
        foreignField: '_id',
        as: 'ulbData',
      },
    },
    {
      $lookup: {
        from: 'states',
        localField: 'state',
        foreignField: '_id',
        as: 'stateData',
      },
    },
    {
      $unwind: {
        path: '$ulbData',
        preserveNullAndEmptyArrays: false,
      },
    },
    {
      $addFields: {
        popCat: popCatQuerySwitch('$ulbData.population'),
      },
    },
    { $match: matchCondition2 },
    {
      $project: {
        ulbId: '$ulbData._id',
        ulbName: '$ulbData.name',
        state: 1,
        stateName: {
          $arrayElemAt: ['$stateData.name', 0],
        },
        auditType,
        year,
        files: [
          {
            // name: { $concat: ['$ulbData.name', '_', year] },
            name: 'Raw_AFS_PDF',
            url: '$fileUrl',
          },
        ],
      },
    },
  ];
};

/**
 * ------------------------------------------------------------------
 * Helper: Create pipeline/ query for getBudget()
 * ------------------------------------------------------------------
 * */
export const getBudgetPipeline = (query: QueryResourcesSectionDto, publicUlbs: PublicUlbs[]) => {
  const { ulb, popCat, ulbType, state, auditType, year } = query;

  const matchCondition1 = { 'yearsData.designYear': year };
  if (year >= XVIFC_FIRST_DESIGN_YEAR) {
    // publicUlbs is already limited to the requested ULB or State.
    matchCondition1['ulb'] = { $in: publicUlbs.find(({ _id }) => String(_id) === YEARS[year])?.ulbs ?? [] };
  } else if (ulb) {
    const ulbIds = [new Types.ObjectId(ulb)];
    // const ulbIds = [new Types.ObjectId('5dd24728437ba31f7eb42e79'), new Types.ObjectId('5dd24728437ba31f7eb42e8c')];
    matchCondition1['ulb'] = { $in: ulbIds };
  }

  const matchCondition2 = {
    'ulbData.isActive': true,
    'ulbData.isPublish': true,
  };

  if (state) matchCondition2['ulbData.state'] = new Types.ObjectId(state);
  if (popCat) matchCondition2['ulbData.state'] = popCat;
  if (ulbType) matchCondition2['ulbData.ulbType'] = new Types.ObjectId(ulbType);

  return [
    {
      $unwind: {
        path: '$yearsData',
        preserveNullAndEmptyArrays: false,
      },
    },
    { $match: matchCondition1 },
    {
      $lookup: {
        from: 'ulbs',
        localField: 'ulb',
        foreignField: '_id',
        as: 'ulbData',
      },
    },
    {
      $unwind: {
        path: '$ulbData',
        preserveNullAndEmptyArrays: false,
      },
    },
    {
      $addFields: {
        popCat: popCatQuerySwitch('$ulbData.population'),
      },
    },
    { $match: matchCondition2 },
    {
      $lookup: {
        from: 'states',
        localField: 'ulbData.state',
        foreignField: '_id',
        as: 'stateData',
      },
    },
    {
      $project: {
        ulbId: '$ulbData._id',
        ulbName: '$ulbData.name',
        state: 1,
        stateName: {
          $arrayElemAt: ['$stateData.name', 0],
        },
        auditType,
        year,
        files: [
          {
            // name: { $concat: ['$ulbData.name', '_', year] },
            name: 'Budget',
            url: { $arrayElemAt: ['$yearsData.files.url', 0] },
          },
        ],
      },
    },
  ];
};
