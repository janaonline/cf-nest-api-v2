import type { Connection } from 'mongoose';
import { Types } from 'mongoose';
import { LAKHS_PER_CRORE, RUPEES_PER_CRORE } from './property-tax-report.constants';

/**
 * Where a Property Tax figure can come from. The report takes, for every city and year, the value
 * from the FIRST source in `PROPERTY_TAX_REPORT_SOURCES` that has one, and shows N/A when none does.
 *
 * To add a source: add a `kind` here with its loader in `SOURCE_LOADERS`, then put a config entry in
 * `PROPERTY_TAX_REPORT_SOURCES` at the priority it should have. To reorder, move the entries.
 */
export type PropertyTaxSourceConfig =
  | {
      kind: 'realTimeApi';
      /** Shown in the report's Source column. */
      label: string;
      /** Key in `datacollections.lineItems`. */
      lineItemCode: string;
      /**
       * Which `datacollections.source` channel this entry reads. 'excelUpload' = records uploaded
       * through the ULB Data Hub Excel upload (source EXCEL_UPLOAD); 'api' = everything else,
       * including records written before `source` existed, which all came through the API.
       */
      channel: 'api' | 'excelUpload';
      treatZeroAsMissing: boolean;
    }
  | {
      kind: 'xvfcPropertyTaxForm';
      label: string;
      /** `propertytaxopmappers.displayPriority`: the form's question number. */
      displayPriority: string;
      /**
       * `propertytaxopmappers.type` values stored under that question. Not needed for correctness, but
       * `type` is indexed and `displayPriority` is not, so this keeps the 2.9M-document query fast.
       */
      types: string[];
      /** Forms (`propertytaxops.status`) whose values are ignored. Draft forms are always ignored. */
      excludedStatuses: string[];
      treatZeroAsMissing: boolean;
    }
  | {
      kind: 'standardizedFile';
      label: string;
      /** Key in `ledgerlogs.lineItems`. */
      lineItemCode: string;
      treatZeroAsMissing: boolean;
    };

/** `datacollections.source` value written by the ULB Data Hub Excel upload. */
export const EXCEL_UPLOAD_SOURCE = 'EXCEL_UPLOAD';

/**
 * Priority order: the first source with a value wins. The two `datacollections` entries never
 * compete — a ULB + year has one active record, from either channel.
 */
export const PROPERTY_TAX_REPORT_SOURCES: PropertyTaxSourceConfig[] = [
  { kind: 'realTimeApi', label: 'Real-Time API', lineItemCode: '11001', channel: 'api', treatZeroAsMissing: true },
  {
    kind: 'realTimeApi',
    label: 'ULB Data Hub (Excel Upload)',
    lineItemCode: '11001',
    channel: 'excelUpload',
    treatZeroAsMissing: true,
  },
  {
    kind: 'xvfcPropertyTaxForm',
    label: 'XVFC Property Tax Form',
    displayPriority: '1.18',
    types: ['cuCollectIncludingCess', 'cessCollect'],
    excludedStatuses: ['REJECTED'],
    treatZeroAsMissing: true,
  },
  { kind: 'standardizedFile', label: 'Annual Financial Statement', lineItemCode: '11001', treatZeroAsMissing: true },
];

export interface SourceLoadContext {
  ulbIds: Types.ObjectId[];
  /** Financial years such as '2024-25'. */
  years: string[];
  /** `years` collection ids by financial year, for sources keyed by year id. */
  yearIdByName: Map<string, Types.ObjectId>;
}

/** Values in ₹ crore, keyed by `valueKey(ulbId, year)`. */
export type SourceValues = Map<string, number>;

export const valueKey = (ulbId: Types.ObjectId | string, year: string): string => `${ulbId.toString()}|${year}`;

/** A usable amount, or null when the source has nothing (missing, blank, not a number, or a zero placeholder). */
export function toAmount(raw: unknown, treatZeroAsMissing: boolean): number | null {
  let num: number;
  if (typeof raw === 'number') num = raw;
  else if (typeof raw === 'string' && raw.trim()) num = Number(raw.replace(/,/g, '').trim());
  else return null;
  if (!Number.isFinite(num)) return null;
  if (treatZeroAsMissing && num === 0) return null;
  return num;
}

// Fields read from the raw collections (projections only — these collections are not owned by this module).
interface DataCollectionDoc {
  ulbId: Types.ObjectId;
  yearCode: string;
  lineItems?: Record<string, unknown>;
}
interface PropertyTaxOpMapperDoc {
  ulb: Types.ObjectId;
  year?: Types.ObjectId | null;
  value?: unknown;
  ptoId?: Types.ObjectId | null;
}
interface LedgerLogDoc {
  ulb_id: Types.ObjectId;
  year: string;
  lineItems?: Record<string, unknown>;
}

type Loader<K extends PropertyTaxSourceConfig['kind']> = (
  db: Connection,
  config: Extract<PropertyTaxSourceConfig, { kind: K }>,
  ctx: SourceLoadContext,
) => Promise<SourceValues>;

/** Line items in `datacollections` (state API pushes, or ULB Data Hub Excel uploads), in rupees. */
const loadRealTimeApi: Loader<'realTimeApi'> = async (db, config, ctx) => {
  // $ne also matches records without a source field: those predate uploads and came through the API
  const channelFilter =
    config.channel === 'excelUpload' ? { source: EXCEL_UPLOAD_SOURCE } : { source: { $ne: EXCEL_UPLOAD_SOURCE } };
  const docs = await db
    .collection<DataCollectionDoc>('datacollections')
    .find(
      {
        ulbId: { $in: ctx.ulbIds },
        yearCode: { $in: ctx.years },
        isActive: true,
        status: 'ACTIVE',
        ...channelFilter,
      },
      { projection: { ulbId: 1, yearCode: 1, [`lineItems.${config.lineItemCode}`]: 1 } },
    )
    .toArray();

  const values: SourceValues = new Map();
  for (const doc of docs) {
    const amount = toAmount(doc.lineItems?.[config.lineItemCode], config.treatZeroAsMissing);
    if (amount !== null) values.set(valueKey(doc.ulbId, doc.yearCode), amount / RUPEES_PER_CRORE);
  }
  return values;
};

/** The XV-FC Property Tax Operationalisation form, stored in lakhs. */
const loadXvfcPropertyTaxForm: Loader<'xvfcPropertyTaxForm'> = async (db, config, ctx) => {
  const yearNameById = new Map<string, string>();
  for (const year of ctx.years) {
    const id = ctx.yearIdByName.get(year);
    if (id) yearNameById.set(id.toString(), year);
  }
  if (!yearNameById.size) return new Map();

  const mapperDocs = await db
    .collection<PropertyTaxOpMapperDoc>('propertytaxopmappers')
    .find(
      {
        type: { $in: config.types },
        displayPriority: config.displayPriority,
        ulb: { $in: ctx.ulbIds },
        year: { $in: [...yearNameById.keys()].map((id) => new Types.ObjectId(id)) },
      },
      { projection: { ulb: 1, year: 1, value: 1, ptoId: 1 } },
    )
    .toArray();

  const formIds = [...new Set(mapperDocs.map((d) => d.ptoId?.toString() ?? '').filter(Boolean))].map(
    (id) => new Types.ObjectId(id),
  );
  const usableForms = new Set(
    (
      await db
        .collection('propertytaxops')
        .find(
          { _id: { $in: formIds }, isDraft: { $ne: true }, status: { $nin: config.excludedStatuses } },
          { projection: { _id: 1 } },
        )
        .toArray()
    ).map((f) => f._id.toString()),
  );

  const values: SourceValues = new Map();
  for (const doc of mapperDocs) {
    if (!usableForms.has(doc.ptoId?.toString() ?? '')) continue;
    const year = yearNameById.get(doc.year?.toString() ?? '');
    const amount = toAmount(doc.value, config.treatZeroAsMissing);
    if (year && amount !== null) values.set(valueKey(doc.ulb, year), amount / LAKHS_PER_CRORE);
  }
  return values;
};

/** Standardized Annual Financial Statement files (`ledgerlogs`), in rupees. */
const loadStandardizedFile: Loader<'standardizedFile'> = async (db, config, ctx) => {
  const docs = await db
    .collection<LedgerLogDoc>('ledgerlogs')
    .find(
      { ulb_id: { $in: ctx.ulbIds }, year: { $in: ctx.years } },
      { projection: { ulb_id: 1, year: 1, [`lineItems.${config.lineItemCode}`]: 1 } },
    )
    .toArray();

  const values: SourceValues = new Map();
  for (const doc of docs) {
    const amount = toAmount(doc.lineItems?.[config.lineItemCode], config.treatZeroAsMissing);
    if (amount !== null) values.set(valueKey(doc.ulb_id, doc.year), amount / RUPEES_PER_CRORE);
  }
  return values;
};

export const SOURCE_LOADERS: { [K in PropertyTaxSourceConfig['kind']]: Loader<K> } = {
  realTimeApi: loadRealTimeApi,
  xvfcPropertyTaxForm: loadXvfcPropertyTaxForm,
  standardizedFile: loadStandardizedFile,
};

export function loadSource(
  db: Connection,
  config: PropertyTaxSourceConfig,
  ctx: SourceLoadContext,
): Promise<SourceValues> {
  const loader = SOURCE_LOADERS[config.kind] as Loader<typeof config.kind>;
  return loader(db, config as never, ctx);
}
