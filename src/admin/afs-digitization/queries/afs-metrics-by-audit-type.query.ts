import type { PipelineStage } from 'mongoose';
import { INVALID_FILE_ERROR_REGEX } from '../digitization-v3/afs-digitization-v3.constants';

const DIGITIZED = 'digitized';
const FAILED = 'failed';
/** Crosscheck confidence (accuracyScore) at or above / below this counts as high / low (same as the v3 score cards). */
const CONFIDENCE_THRESHOLD = 80;
const ARITHMETIC_SKIPPED = 'SKIPPED';

const count = (cond: unknown) => ({ $sum: { $cond: [cond, 1, 0] } });
const sumIf = (cond: unknown, value: unknown) => ({ $sum: { $cond: [cond, value, 0] } });

/** Counters shared by every grouping. Scores and assessments are counted for digitized files only. */
const ACCUMULATORS = {
  digitized: count('$isDigitized'),
  digitizedPages: sumIf('$isDigitized', '$pages'),
  failed: count('$isFailed'),
  failedPages: sumIf('$isFailed', '$pages'),
  invalid: count('$isInvalid'),
  invalidPages: sumIf('$isInvalid', '$pages'),
  withScores: count({ $and: ['$isDigitized', '$hasScores'] }),
  accuracySum: sumIf({ $and: ['$isDigitized', '$hasAccuracy'] }, '$accuracy'),
  accuracyCount: count({ $and: ['$isDigitized', '$hasAccuracy'] }),
  confidenceHigh: count({ $and: ['$isDigitized', '$hasAccuracy', { $gte: ['$accuracy', CONFIDENCE_THRESHOLD] }] }),
  confidenceLow: count({ $and: ['$isDigitized', '$hasAccuracy', { $lt: ['$accuracy', CONFIDENCE_THRESHOLD] }] }),
  arithmeticPass: count({ $and: ['$isDigitized', { $eq: ['$arithmetic', 'PASS'] }] }),
  arithmeticFail: count({ $and: ['$isDigitized', { $eq: ['$arithmetic', 'FAIL'] }] }),
  arithmeticSkipped: count({ $and: ['$isDigitized', { $eq: ['$arithmetic', ARITHMETIC_SKIPPED] }] }),
  overallPass: count({ $and: ['$isDigitized', { $eq: ['$overall', 'PASS'] }] }),
  overallPartial: count({ $and: ['$isDigitized', { $eq: ['$overall', 'PARTIAL'] }] }),
  overallFail: count({ $and: ['$isDigitized', { $eq: ['$overall', 'FAIL'] }] }),
  mismatches: count({ $and: ['$isDigitized', { $eq: ['$mismatch', true] }] }),
};
const ACCUMULATOR_FIELDS = Object.fromEntries(Object.keys(ACCUMULATORS).map((key) => [key, 1]));

/**
 * One file per ULB / year / docType / audit type, preferring afsFile over ulbFile like the overall metrics, then
 * grouped by `groupId` with the shared counters. `finish` stages shape the output rows.
 */
const buildPipeline = (groupId: unknown, finish: PipelineStage[]): PipelineStage[] => [
  {
    $group: {
      _id: { ulb: '$ulb', year: '$year', docType: '$docType', auditType: '$auditType' },
      file: { $first: { $cond: [{ $ifNull: ['$afsFile', false] }, '$afsFile', '$ulbFile'] } },
    },
  },
  // Only active, published ULBs count, like the "With PDF" figure of the v3 list
  {
    $lookup: {
      from: 'ulbs',
      localField: '_id.ulb',
      foreignField: '_id',
      pipeline: [{ $project: { isActive: 1, isPublish: 1 } }],
      as: 'u',
    },
  },
  { $unwind: '$u' },
  { $addFields: { isActive: '$u.isActive', isPublish: '$u.isPublish' } },
  { $match: { isActive: true, isPublish: true } },
  {
    $project: {
      auditType: '$_id.auditType',
      year: '$_id.year',
      docType: '$_id.docType',
      status: '$file.digitizationStatus',
      message: { $ifNull: ['$file.digitizationMsg', ''] },
      pages: { $ifNull: ['$file.noOfPages', 0] },
      accuracy: '$file.scores.accuracyScore',
      arithmetic: '$file.scores.arithmeticAssessment',
      overall: '$file.scores.overallAssessment',
      hasScores: { $ne: [{ $type: '$file.scores' }, 'missing'] },
      // Files digitized before `isMismatch` moved into `scores` still carry it on the file itself
      mismatch: { $ifNull: ['$file.scores.isMismatch', '$file.isMismatch'] },
    },
  },
  {
    $addFields: {
      isDigitized: { $eq: ['$status', DIGITIZED] },
      // A failed file whose error says the file itself is unusable is an invalid file, not a failed one
      isInvalid: {
        $and: [{ $eq: ['$status', FAILED] }, { $regexMatch: { input: '$message', regex: INVALID_FILE_ERROR_REGEX, options: 'i' } }],
      },
      hasAccuracy: { $isNumber: '$accuracy' },
    },
  },
  { $addFields: { isFailed: { $and: [{ $eq: ['$status', FAILED] }, { $not: ['$isInvalid'] }] } } },
  { $group: { _id: groupId, ...ACCUMULATORS } } as PipelineStage,
  ...finish,
];

/** Counters per audit type (audited / unAudited). Rows: `{ auditType, digitized, failed, ... }`. */
export const AfsMetricsByAuditTypePipeline = buildPipeline('$auditType', [
  { $addFields: { auditType: '$_id' } },
  { $project: { _id: 0 } },
]);

/**
 * Counters per audit type x year x docType. Rows: `{ auditType, year: '2023-24', docType: 'bal_sheet', digitized, ... }`.
 *
 * @param yearCollection MongoDB collection name of the Year model (`year` on afs_xl_files is an ObjectId).
 */
export const buildAfsMetricsByAuditYearDocTypePipeline = (yearCollection: string) =>
  buildPipeline({ auditType: '$auditType', year: '$year', docType: '$docType' }, [
    { $lookup: { from: yearCollection, localField: '_id.year', foreignField: '_id', as: 'yearDoc' } },
    {
      $project: {
        _id: 0,
        auditType: '$_id.auditType',
        year: { $ifNull: [{ $arrayElemAt: ['$yearDoc.year', 0] }, 'Unknown'] },
        docType: { $ifNull: ['$_id.docType', 'unknown'] },
        ...ACCUMULATOR_FIELDS,
      },
    },
  ]);
