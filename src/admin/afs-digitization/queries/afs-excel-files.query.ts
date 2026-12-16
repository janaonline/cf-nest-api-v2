import { PipelineStage, Types } from 'mongoose';
import { YearIdToLabel } from 'src/core/constants/years';
import { buildPopulationMatch } from 'src/core/helpers/populationCategory.helper';
import { DigitizationStatuses } from 'src/schemas/afs/enums';
import { popCatQuerySwitch } from 'src/shared/utils/mongo-query.utils';
import { DOC_TYPES, getAfsDocType } from '../constants/docTypes';
import { AuditorReportDto } from '../dto/auditor-report.dto';
import { DigitizationReportQueryDto, DocumentType } from '../dto/digitization-report-query.dto';
import { ResourcesSectionExcelListDto } from '../dto/resources-section-excel-list.dto';
import { ResourcesSectionExcelReportDto } from '../dto/resources-section-excel-report.dto';

function digitizationStatusCond(query: DigitizationReportQueryDto, isTotal = false) {
  const status = query.digitizationStatus;
  let cond = {};
  if (status === DigitizationStatuses.NOT_DIGITIZED) {
    cond = {
      $and: [
        { 'afsFiles.ulbFile.digitizationStatus': { $exists: false } },
        // { 'afsFiles.ulbFile.digitizationStatus': status },
        { 'afsFiles.afsFile.digitizationStatus': { $exists: false } },
        // { 'afsFiles.afsFile.digitizationStatus': status },
      ],
    };
  } else {
    cond = {
      $or: [{ 'afsFiles.ulbFile.digitizationStatus': status }, { 'afsFiles.afsFile.digitizationStatus': status }],
    };
  }
  const pipeline: { [key: string]: any }[] = [{ $match: { ...cond } }];
  if (!isTotal && query.limit) {
    pipeline.push({ $skip: (query.page - 1) * query.limit });
    pipeline.push({ $limit: query.limit });
  }

  return pipeline;
}

function getAfsLookupPipeline(query: DigitizationReportQueryDto) {
  const yearIdObj = new Types.ObjectId(query.yearId);
  const collectionName =
    query.docType === (DocumentType.AUDITORS_REPORT as string) ? 'afs_auditors_report' : 'afs_xl_files';
  return [
    {
      $lookup: {
        from: collectionName,
        let: {
          ulbId: '$ulb', // annualaccountdatas.ulb
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$year', yearIdObj] }, // match year
                  { $eq: ['$ulb', '$$ulbId'] }, // match ulb
                  { $eq: ['$docType', query.docType] }, // match docType
                  { $eq: ['$auditType', query.auditType] }, // match auditType
                ],
              },
            },
          },
          // Drop heavy binary fields early (avoids carrying them through the pipeline)
          {
            $project: {
              // keep whichever metadata you need
              year: 1,
              ulb: 1,
              auditType: 1,
              docType: 1,
              createdAt: 1,
              updatedAt: 1,
              ulbFile: 1,
              afsFile: 1,
              // drop data fields
              // 'ulbFile.data': 0,
              // 'afsFile.data': 0,
            },
          },
          { $project: { 'ulbFile.data': 0, 'afsFile.data': 0 } },
        ],
        as: 'afsFiles',
      },
    },
    {
      $unwind: {
        path: '$afsFiles',
        preserveNullAndEmptyArrays: true,
      },
    },
  ];
}

function getStateLookup() {
  return [
    {
      $lookup: {
        from: 'states',
        localField: 'ulbDoc.state',
        foreignField: '_id',
        pipeline: [{ $match: { isActive: true, isPublish: true } }, { $project: { name: 1 } }],
        as: 'stateDoc',
      },
    },
    { $unwind: '$stateDoc' },
  ];
}

/** `isActive`: only active (default) or only inactive ULBs; undefined = both. */
export function getUlbsLookupPipeline(query: DigitizationReportQueryDto, isActive: boolean | undefined = true) {
  const stateObjectIds =
    query.stateId && query.stateId.length > 0 ? query.stateId.map((id) => new Types.ObjectId(id)) : undefined;
  const populationRange = buildPopulationMatch(query.populationCategory || '');

  return [
    {
      $lookup: {
        from: 'ulbs',
        localField: 'ulb',
        foreignField: '_id',
        pipeline: [
          {
            $match: {
              ...(isActive !== undefined && { isActive }),
              isPublish: true,
              ...(stateObjectIds && { state: { $in: stateObjectIds } }),
              ...(query.populationCategory && populationRange),
            },
          },
          // keep only what you actually use downstream
          { $project: { name: 1, code: 1, state: 1, population: 1 } },
        ],
        as: 'ulbDoc',
      },
    },
    { $unwind: '$ulbDoc' },
  ];
}

function getAnnualAccountsDataFields(query: DigitizationReportQueryDto) {
  return [
    {
      $project: {
        _id: 1,
        ulb: 1,
        currentFormStatus: 1,
        ulbSubmit: 1,
        status: 1,
        actionTakenByRole: 1,
        isDraft: 1,
        isActive: 1,

        // keep only the pdf you actually return
        [`${query.docType}`]: `$${query.auditType}.provisional_data.${query.docType}.pdf`,
      },
    },
  ];
}
export const afsQuery = (query: DigitizationReportQueryDto): any[] => {
  // mongoose.set('debug', true);
  const yearObjectId = new Types.ObjectId(query.yearId);
  // const ulbObjectIds = new Types.ObjectId(query.ulbId);

  const ulbObjectIds =
    query.ulbId && query.ulbId.length > 0 ? query.ulbId.map((id) => new Types.ObjectId(id)) : undefined;
  const yearLabel = YearIdToLabel[`${query.yearId}`];
  const skip = (query.page - 1) * query.limit;
  // const digitizationStatusCondition = ;

  return [
    {
      $match: {
        // 'audited.year': yearObjectId,
        [`${query.auditType}.year`]: yearObjectId,
        ...(ulbObjectIds && { ulb: { $in: ulbObjectIds } }), // optional ulb filter
      },
    },
    // EARLY PROJECT: keep only what you need + the pdf field you expose
    ...getAnnualAccountsDataFields(query),
    // Join ULB collection to get ULB name / code / state id
    ...getUlbsLookupPipeline(query),
    // { $unwind: '$ulbDoc' },
    { $sort: { [query.sortBy || 'ulbDoc.name']: query.sortOrder === 'desc' ? -1 : 1 } },
    // Apply digitizationStatus filter if provided (after lookup since it depends on joined data)
    ...(!query.digitizationStatus && query.limit
      ? [{ $skip: skip }, ...(query.limit ? [{ $limit: query.limit }] : [])]
      : []), // Pagination
    ...getAfsLookupPipeline(query),
    ...(query.digitizationStatus ? digitizationStatusCond(query) : []),
    //   Join State collection to get State name
    ...getStateLookup(),

    // Shape the main document
    {
      $project: {
        _id: 1,
        ulb: 1,
        // [`${query.docType}`]: `$${query.auditType}.provisional_data.${query.docType}.pdf`,
        [`${query.docType}`]: 1,
        currentFormStatus: 1,
        ulbSubmit: 1,
        status: 1,
        actionTakenByRole: 1,
        isDraft: 1,
        afsFiles: 1,
        isActive: 1,
        // 'afsFiles.files.data': 0,

        ulbPopulation: '$ulbDoc.population',
        ulbName: '$ulbDoc.name',
        ulbCode: '$ulbDoc.code',
        stateId: '$ulbDoc.state',
        stateName: '$stateDoc.name',
        doctType: `${DOC_TYPES[`${query.docType}`]}`,
        yearLabel: yearLabel,
        year: yearObjectId,
      },
    },

    // {
    //   $project: {
    //     'afsFiles.ulbFile.data': 0,
    //     'afsFiles.afsFile.data': 0,
    //   },
    // },
  ];
};

export const afsCountQuery = (query: DigitizationReportQueryDto): any[] => {
  const yearObjectId = new Types.ObjectId(query.yearId);
  const ulbObjectIds = query.ulbId ? query.ulbId.map((id) => new Types.ObjectId(id)) : undefined;
  // const stateObjectIds = query.stateId ? query.stateId.map((id) => new Types.ObjectId(id)) : undefined;
  // const populationRange = buildPopulationMatch(query.populationCategory || '');
  return [
    {
      $match: {
        // 'audited.year': yearObjectId,
        [`${query.auditType}.year`]: yearObjectId,
        ...(ulbObjectIds && { ulb: { $in: ulbObjectIds } }), // optional ulb filter
      },
    },
    // same ULB filtering logic (state/population) without carrying big fields
    { $project: { _id: 1, ulb: 1 } },
    // Join ULB collection to get ULB name / code / state id
    ...getUlbsLookupPipeline(query),
    // { $unwind: '$ulbDoc' },
    ...(query.digitizationStatus ? getAfsLookupPipeline(query) : []),
    ...(query.digitizationStatus ? digitizationStatusCond(query, true) : []),
    {
      $count: 'count',
    },
  ];
};

// Helper: Since both afsFile and ulbFile can be present, we need to prioritize afsFile if digitized, else ulbFile if digitized.
// This $addFields stage adds a new field 'file' which contains the relevant file based on the priority, and 'fileType' to indicate which one it is
const addFileFieldsAfsFileVsUlbFile = {
  $addFields: {
    file: {
      $switch: {
        branches: [
          {
            case: { $eq: ['$afsFile.digitizationStatus', 'digitized'] },
            then: '$afsFile',
          },
          {
            case: { $eq: ['$ulbFile.digitizationStatus', 'digitized'] },
            then: '$ulbFile',
          },
        ],
        default: null,
      },
    },
    fileType: {
      $switch: {
        branches: [
          {
            case: { $eq: ['$afsFile.digitizationStatus', 'digitized'] },
            then: 'afsFile',
          },
          {
            case: { $eq: ['$ulbFile.digitizationStatus', 'digitized'] },
            then: 'ulbFile',
          },
        ],
        default: null,
      },
    },
  },
};

/**
 * A file slot is publishable when it is digitized and, if it has an overall assessment, that assessment is PASS.
 * Legacy files (no `scores.overallAssessment`) stay publishable on digitized status alone.
 */
const publishableSlot = (slot: 'ulbFile' | 'afsFile') => ({
  $and: [
    { $eq: [`$${slot}.digitizationStatus`, 'digitized'] },
    {
      $or: [
        { $eq: [{ $ifNull: [`$${slot}.scores.overallAssessment`, null] }, null] },
        { $eq: [`$${slot}.scores.overallAssessment`, 'PASS'] },
      ],
    },
  ],
});

// Same priority as addFileFieldsAfsFileVsUlbFile (afsFile first, then ulbFile) but with the PASS rule applied.
const addPublishableFileFields = {
  $addFields: {
    file: {
      $switch: {
        branches: [
          { case: publishableSlot('afsFile'), then: '$afsFile' },
          { case: publishableSlot('ulbFile'), then: '$ulbFile' },
        ],
        default: null,
      },
    },
    fileType: {
      $switch: {
        branches: [
          { case: publishableSlot('afsFile'), then: 'afsFile' },
          { case: publishableSlot('ulbFile'), then: 'ulbFile' },
        ],
        default: null,
      },
    },
  },
};

export const getAfsListPipeline = (query: ResourcesSectionExcelListDto): PipelineStage[] => {
  const pipeline: PipelineStage[] = [];
  const yearId = new Types.ObjectId(query.yearId as string);

  // Project only required fields (avoid ulbFile.data and afsFile.data)
  pipeline.push({
    $project: {
      'ulbFile.noOfPages': 1,
      'ulbFile.digitizationStatus': 1,
      'ulbFile.excelUrl': 1,
      'ulbFile.createdAt': 1,
      'ulbFile.scores.overallAssessment': 1,

      'afsFile.noOfPages': 1,
      'afsFile.digitizationStatus': 1,
      'afsFile.excelUrl': 1,
      'afsFile.createdAt': 1,
      'afsFile.scores.overallAssessment': 1,

      ulb: 1,
      year: 1,
      auditType: 1,
      docType: 1,
    },
  });

  // Filter based on yearId
  pipeline.push({ $match: { year: yearId } });

  // Add ULB filter if provided
  const ulbObjectIds =
    query.ulbId && query.ulbId.length > 0 ? query.ulbId.map((id: string) => new Types.ObjectId(id)) : undefined;
  if (ulbObjectIds) {
    pipeline.push({ $match: { ulb: { $in: ulbObjectIds } } });
  }

  pipeline.push(
    // Priority 1: afsFile if digitized, Priority 2: ulbFile if digitized (files with an assessment must be PASS)
    addPublishableFileFields,

    // Keep only documents which have a digitized file (digitizationStatus = 'digitized')
    { $match: { file: { $ne: null } } },

    // Lookup from annual accounts collection.
    {
      $lookup: {
        from: 'annualaccountdatas',
        let: {
          ulbId: '$ulb',
          auditType: '$auditType',
        },
        pipeline: [
          { $match: { $expr: { $eq: ['$ulb', '$$ulbId'] } } },
          {
            $match: {
              // If auditType is 'audited' then filter audited.year in annual accounts collection.
              // If auditType is 'unAudited' then filter unAudited.year in annual accounts collection.
              $expr: {
                $cond: [
                  { $eq: ['$$auditType', 'audited'] },
                  { $eq: ['$audited.year', yearId] },
                  { $eq: ['$unAudited.year', yearId] },
                ],
              },
              // Fetch only Under review by MoHUA and Approved by MoHUA.
              $or: [
                { status: 'APPROVED', actionTakenByRole: 'STATE' },
                { status: 'APPROVED', actionTakenByRole: 'MoHUA' },
                { status: 'PENDING', actionTakenByRole: 'MoHUA' },
                { currentFormStatus: { $in: [4, 6] } },
              ],
            },
          },
          { $project: { _id: 1 } },
        ],
        as: 'aaData',
      },
    },

    // Unwind aaData
    {
      $unwind: {
        path: '$aaData',
        preserveNullAndEmptyArrays: false,
      },
    },

    // Lookup from ulbs collection.
    {
      $lookup: {
        from: 'ulbs',
        let: { ulbId: '$ulb' },
        pipeline: [
          { $match: { $expr: { $eq: ['$_id', '$$ulbId'] } } },
          { $project: { name: 1, state: 1, population: 1, isPublish: true } },
        ],
        as: 'ulbData',
      },
    },

    // Lookup from states collection.
    {
      $lookup: {
        from: 'states',
        let: { stateId: { $arrayElemAt: ['$ulbData.state', 0] } },
        pipeline: [
          { $match: { $expr: { $eq: ['$_id', '$$stateId'] } } },
          { $project: { name: 1, state: 1, isPublish: 1 } },
        ],
        as: 'stateData',
      },
    },

    // Unwind ulbData
    {
      $unwind: {
        path: '$ulbData',
        preserveNullAndEmptyArrays: false,
      },
    },

    // Unwind stateData
    {
      $unwind: {
        path: '$stateData',
        preserveNullAndEmptyArrays: false,
      },
    },
  );

  // If state filter is provided
  const stateIds =
    query.stateId && query.stateId.length > 0 ? query.stateId.map((id: string) => new Types.ObjectId(id)) : undefined;
  if (stateIds) {
    pipeline.push({ $match: { 'stateData._id': { $in: stateIds } } });
  }

  // If population category filter is provided
  if (query.populationCategory) {
    const switchStage = popCatQuerySwitch('$ulbData.population');
    pipeline.push({ $addFields: { popCat: switchStage } }, { $match: { popCat: query.populationCategory } });
  }

  // Create group to avoid re-entries
  pipeline.push({
    $group: {
      _id: '$ulb',
      auditType: { $first: '$auditType' },
      fileType: { $first: '$fileType' },
      type: { $first: 'excel' },
      ulbId: { $first: '$ulb' },
      year: { $first: query.year },
      // Older files have no createdAt; fall back to the document's creation time (from its ObjectId).
      modifiedAt: { $first: { $ifNull: ['$file.createdAt', { $toDate: '$_id' }] } },
      ulbName: { $first: '$ulbData.name' },
      state: { $first: '$stateData.name' },
      fileName: {
        $first: {
          $concat: [
            { $ifNull: ['$stateData.name', 'UnknownState'] },
            '_',
            { $ifNull: ['$ulbData.name', 'UnknownULB'] },
            '_',
            query.year,
            '_ocr_',
            {
              $cond: [{ $eq: ['$fileType', 'afsFile'] }, 'outsourced', { $ifNull: ['$auditType', 'unknown'] }],
            },
          ],
        },
      },
    },
  });

  const skip = query.skip || 0;
  const limit = 10;
  // const limit = query.limit || 10;
  pipeline.push({ $sort: { modifiedAt: -1 } }, { $skip: skip }, { $limit: limit });

  // console.log(JSON.stringify(pipeline, null, 2));
  return pipeline;
};

export const getAfsReportPipeline = (query: ResourcesSectionExcelReportDto): PipelineStage[] => {
  const pipeline = [
    {
      $match: {
        ulb: new Types.ObjectId(query.ulbId),
        year: new Types.ObjectId(query.yearId),
        auditType: query.auditType,
        [`${query.fileType}.digitizationStatus`]: 'digitized',
        // Files with an assessment must be PASS; legacy files have no assessment and are unaffected.
        $or: [
          { [`${query.fileType}.scores.overallAssessment`]: { $exists: false } },
          { [`${query.fileType}.scores.overallAssessment`]: 'PASS' },
        ],
      },
    },
    // TODO: Fix URLs, URL is stored without /
    {
      $project: {
        url: {
          $cond: [
            { $regexMatch: { input: `$${query.fileType}.excelUrl`, regex: /^\// } },
            `$${query.fileType}.excelUrl`,
            { $concat: ['/', `$${query.fileType}.excelUrl`] },
          ],
        },
        name: getAfsDocType('$docType'),
      },
    },
    // {
    //   $project: {
    //     url: '/' + `$${query.fileType}.excelUrl`,
    //     name: getAfsDocType('$docType'),
    //   },
    // },
  ];
  // console.log(JSON.stringify(pipeline, null, 2));
  return pipeline;
};

/**
 * Generates a MongoDB aggregation pipeline to retrieve auditor report URLs.
 *
 * Filters documents by ULB ID, year ID, document type (auditor_report), and audit type (audited).
 * Enriches the pipeline with file field mappings, then filters for approved audit decisions.
 * Finally, projects only the digitized file URL from the matching documents.
 *
 * @param query - The auditor report query parameters containing ulbId and yearId
 * @returns An array of MongoDB pipeline stages to fetch auditor report file URLs
 */
export const getAuditorReportUrlPipeline = (query: AuditorReportDto): PipelineStage[] => {
  return [
    {
      $match: {
        ulb: new Types.ObjectId(query.ulbId),
        year: new Types.ObjectId(query.yearId),
        docType: 'auditor_report',
        auditType: 'audited',
      },
    },
    addFileFieldsAfsFileVsUlbFile,
    { $match: { 'file.data.audit.decision': 'approved' } },
    { $project: { file: { url: '$file.digitizedFileUrl' } } },
  ];
};
