import { AfsMetricsResolveStages } from './afs-metrics-data.query';

/**
 * Digitized files (and their pages) per year x docType, counted the same way as the overall `filesDigitized`:
 * one file per ULB / year / docType, digitized when its audited or un-audited file is digitized.
 * Rows: `{ year: '2023-24', docType: 'bal_sheet', files, pages }`.
 *
 * @param yearCollection MongoDB collection name of the Year model (`year` on afs_xl_files is an ObjectId).
 */
export const buildAfsMetricsByYearDocTypePipeline = (yearCollection: string) => [
  ...AfsMetricsResolveStages,

  {
    $project: {
      hasDigitized: {
        $or: [
          { $eq: ['$auditedResolved.digitizationStatus', 'digitized'] },
          { $eq: ['$unAuditedResolved.digitizationStatus', 'digitized'] },
        ],
      },
      pages: {
        $ifNull: [
          {
            $cond: [{ $eq: ['$auditedResolved.digitizationStatus', 'digitized'] }, '$auditedResolved.noOfPages', null],
          },
          {
            $cond: [
              { $eq: ['$unAuditedResolved.digitizationStatus', 'digitized'] },
              '$unAuditedResolved.noOfPages',
              null,
            ],
          },
          0,
        ],
      },
    },
  },
  { $match: { hasDigitized: true } },

  {
    $group: {
      _id: { year: '$_id.year', docType: '$_id.docType' },
      files: { $sum: 1 },
      pages: { $sum: '$pages' },
    },
  },

  { $lookup: { from: yearCollection, localField: '_id.year', foreignField: '_id', as: 'yearDoc' } },
  {
    $project: {
      _id: 0,
      year: { $ifNull: [{ $arrayElemAt: ['$yearDoc.year', 0] }, 'Unknown'] },
      docType: { $ifNull: ['$_id.docType', 'unknown'] },
      files: 1,
      pages: 1,
    },
  },
];
