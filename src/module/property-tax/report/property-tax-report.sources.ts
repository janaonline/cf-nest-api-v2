import type { Connection } from 'mongoose';
import { Types } from 'mongoose';
import { LAKHS_PER_CRORE, RUPEES_PER_CRORE } from './property-tax-report.constants';

/**
 * Where a Property Tax collection figure can come from. The report takes, for every ULB and year, the
 * value from the FIRST source in `PROPERTY_TAX_REPORT_SOURCES` that has one, and shows N/A when none does.
 *
 * To add a source: add a `kind` here with its loader in `SOURCE_LOADERS`, then put a config entry in
 * `PROPERTY_TAX_REPORT_SOURCES` at the priority it should have. To reorder, move the entries.
 */
interface SourceDescription {
  /** Shown in the report's Source column. */
  label: string;
  /** Name and definition on the Excel Glossary sheet. */
  glossaryName: string;
  definition: string;
  treatZeroAsMissing: boolean;
}

export type PropertyTaxSourceConfig =
  | (SourceDescription & {
      kind: 'realTimeApi';
      /**
       * Keys in `datacollections.lineItems`, added together (Property Tax + Water Tax + Sewerage Tax).
       * A missing code counts as 0; the figure is N/A only when every code is missing.
       */
      lineItemCodes: string[];
      /**
       * Which `datacollections.source` channel this entry reads. 'excelUpload' = records uploaded
       * through the ULB Data Hub Excel upload (source EXCEL_UPLOAD); 'api' = everything else,
       * including records written before `source` existed, which all came through the API.
       */
      channel: 'api' | 'excelUpload';
    })
  | (SourceDescription & {
      kind: 'xvfcPropertyTaxForm';
      /** `propertytaxopmappers.displayPriority`: the form's question number. */
      displayPriority: string;
      /**
       * `propertytaxopmappers.type` values stored under that question. Not needed for correctness, but
       * `type` is indexed and `displayPriority` is not, so this keeps the 2.9M-document query fast.
       */
      types: string[];
      /**
       * Forms (`propertytaxops.currentFormStatus`) whose values are used. Draft forms are always ignored.
       * Codes are the legacy (pre-XVI FC) form-status codes, as in `web/resources-section/constants.ts`:
       * 4 = Under Review by MoHUA, 6 = Approved by MoHUA. Not the XVI FC `FORM_STATUS` numbering.
       */
      formStatuses: number[];
    })
  | (SourceDescription & {
      kind: 'standardizedFile';
      /** Keys in `ledgerlogs.lineItems`, added together the same way as the Real-Time API codes. */
      lineItemCodes: string[];
    });

/** `datacollections.source` value written by the ULB Data Hub Excel upload. */
export const EXCEL_UPLOAD_SOURCE = 'EXCEL_UPLOAD';

/** Property Tax, Water Tax and Sewerage Tax: the report's "Property Tax collection" is their sum. */
export const PROPERTY_TAX_LINE_ITEM_CODES = ['11001', '11002', '11003'];

/** Legacy `propertytaxops.currentFormStatus` codes (not the XVI FC `FORM_STATUS` numbering). */
export const LEGACY_FORM_STATUS = { UNDER_REVIEW_BY_MOHUA: 4, APPROVED_BY_MOHUA: 6 } as const;

/**
 * Priority order: the first source with a value wins. The two `datacollections` entries never
 * compete — a ULB + year has one active record, from either channel.
 */
export const PROPERTY_TAX_REPORT_SOURCES: PropertyTaxSourceConfig[] = [
  {
    kind: 'realTimeApi',
    label: 'Real-Time API',
    glossaryName: 'Real-Time API',
    definition:
      'Property Tax data received directly from State digital systems integrated with CityFinance through API. ' +
      'Data pushed by States is automatically updated on the CityFinance dashboard.',
    lineItemCodes: PROPERTY_TAX_LINE_ITEM_CODES,
    channel: 'api',
    treatZeroAsMissing: true,
  },
  {
    kind: 'realTimeApi',
    label: 'ULB Data Hub (Excel Upload)',
    glossaryName: 'ULB Data Hub (Excel Upload)',
    definition: 'Property Tax data uploaded by ULBs in the Excel template on the CityFinance Municipal Data Hub.',
    lineItemCodes: PROPERTY_TAX_LINE_ITEM_CODES,
    channel: 'excelUpload',
    treatZeroAsMissing: true,
  },
  {
    kind: 'xvfcPropertyTaxForm',
    label: 'XVFC Property Tax Form',
    glossaryName: 'XV Finance Commission (XVFC) Property Tax Form',
    definition:
      'Property Tax data reported by ULBs through the Property Tax & User Charges Form on CityFinance as part ' +
      'of XVFC compliance.',
    // 1.18 is collection including cess. The ULB trend chart (property-tax.constants.ts) uses 1.20
    // (excluding cess); the report follows the requirement, which asks for 1.18.
    displayPriority: '1.18',
    types: ['cuCollectIncludingCess', 'cessCollect'],
    formStatuses: [LEGACY_FORM_STATUS.UNDER_REVIEW_BY_MOHUA, LEGACY_FORM_STATUS.APPROVED_BY_MOHUA],
    treatZeroAsMissing: true,
  },
  {
    kind: 'standardizedFile',
    label: 'Annual Financial Statement',
    glossaryName: 'Annual Financial Statements (Ledger Data)',
    definition:
      'Property Tax data extracted from the standardized ledger heads of ULBs, based on their annual financial ' +
      'statements uploaded on CityFinance. The data from AFS denotes Demand data.',
    lineItemCodes: PROPERTY_TAX_LINE_ITEM_CODES,
    treatZeroAsMissing: true,
  },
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

/**
 * The sum of the given line items, or null when none of them has a value (or, when configured, when
 * they add up to 0 — a record of zero placeholders is no data).
 */
export function sumLineItems(
  lineItems: Record<string, unknown> | undefined,
  codes: string[],
  treatZeroAsMissing: boolean,
): number | null {
  let total: number | null = null;
  for (const code of codes) {
    const amount = toAmount(lineItems?.[code], false);
    if (amount !== null) total = (total ?? 0) + amount;
  }
  if (total === null || (treatZeroAsMissing && total === 0)) return null;
  return total;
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
interface PropertyTaxOpDoc {
  _id: Types.ObjectId;
  modifiedAt?: Date | null;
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

const lineItemProjection = (codes: string[]): Record<string, 1> =>
  Object.fromEntries(codes.map((code) => [`lineItems.${code}`, 1 as const]));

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
      { projection: { ulbId: 1, yearCode: 1, ...lineItemProjection(config.lineItemCodes) } },
    )
    .toArray();

  const values: SourceValues = new Map();
  for (const doc of docs) {
    const amount = sumLineItems(doc.lineItems, config.lineItemCodes, config.treatZeroAsMissing);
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
  // Several forms (one per design year) can report the same past year; the most recently updated wins.
  const formUpdatedAt = new Map(
    (
      await db
        .collection<PropertyTaxOpDoc>('propertytaxops')
        .find(
          { _id: { $in: formIds }, isDraft: { $ne: true }, currentFormStatus: { $in: config.formStatuses } },
          { projection: { _id: 1, modifiedAt: 1 } },
        )
        .toArray()
    ).map((f) => [f._id.toString(), f.modifiedAt ? new Date(f.modifiedAt).getTime() : 0]),
  );

  const values: SourceValues = new Map();
  const valueUpdatedAt = new Map<string, number>();
  for (const doc of mapperDocs) {
    const updatedAt = formUpdatedAt.get(doc.ptoId?.toString() ?? '');
    if (updatedAt === undefined) continue;
    const year = yearNameById.get(doc.year?.toString() ?? '');
    const amount = toAmount(doc.value, config.treatZeroAsMissing);
    if (!year || amount === null) continue;
    const key = valueKey(doc.ulb, year);
    if ((valueUpdatedAt.get(key) ?? -1) > updatedAt) continue;
    valueUpdatedAt.set(key, updatedAt);
    values.set(key, amount / LAKHS_PER_CRORE);
  }
  return values;
};

/** Standardized Annual Financial Statement files (`ledgerlogs`), in rupees. */
const loadStandardizedFile: Loader<'standardizedFile'> = async (db, config, ctx) => {
  const docs = await db
    .collection<LedgerLogDoc>('ledgerlogs')
    .find(
      { ulb_id: { $in: ctx.ulbIds }, year: { $in: ctx.years } },
      { projection: { ulb_id: 1, year: 1, ...lineItemProjection(config.lineItemCodes) } },
    )
    .toArray();

  const values: SourceValues = new Map();
  for (const doc of docs) {
    const amount = sumLineItems(doc.lineItems, config.lineItemCodes, config.treatZeroAsMissing);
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
