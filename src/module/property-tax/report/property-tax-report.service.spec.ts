import { ForbiddenException } from '@nestjs/common';
import { getConnectionToken } from '@nestjs/mongoose';
import { Test, TestingModule } from '@nestjs/testing';
import { Workbook } from 'exceljs';
import { Types } from 'mongoose';
import type { AuthUser } from '../../auth/auth-user.interface';
import { PROPERTY_TAX_SHEET_NAME } from './property-tax-report.excel';
import { PropertyTaxReportService } from './property-tax-report.service';

type Query = Record<string, unknown>;

const same = (a: unknown, b: unknown) => String(a) === String(b);

/** Enough of Mongo's matching for the service's queries: equality, $in, $nin and $ne on top-level fields. */
function matches(doc: Record<string, unknown>, query: Query): boolean {
  return Object.entries(query).every(([field, cond]) => {
    const value = doc[field];
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !Array.isArray(cond)) {
      const c = cond as Record<string, unknown>;
      if ('$in' in c && !(c['$in'] as unknown[]).some((v) => same(v, value))) return false;
      if ('$nin' in c && (c['$nin'] as unknown[]).some((v) => same(v, value))) return false;
      if ('$ne' in c && same(c['$ne'], value) && value !== undefined) return false;
      return true;
    }
    return same(cond, value);
  });
}

/** Stand-in for the raw Mongo connection that filters the given rows and records every query. */
const makeDb = (rows: Record<string, Record<string, unknown>[]>) => {
  const queries: { collection: string; query: Query }[] = [];
  const db = {
    collection: jest.fn((name: string) => ({
      find: jest.fn((query: Query) => {
        queries.push({ collection: name, query });
        return { toArray: () => Promise.resolve((rows[name] ?? []).filter((d) => matches(d, query))) };
      }),
    })),
  };
  return { db, queries };
};

const ap = new Types.ObjectId();
const kerala = new Types.ObjectId();
const delhi = new Types.ObjectId();
const ndmc = new Types.ObjectId();
const chandigarh = new Types.ObjectId();
const testState = new Types.ObjectId();
const mcChandigarh = new Types.ObjectId();
const testUlb = new Types.ObjectId();
const rajam = new Types.ObjectId();
const tuni = new Types.ObjectId();
const kochi = new Types.ObjectId();
const year2324 = new Types.ObjectId();
const year2425 = new Types.ObjectId();
const formA = new Types.ObjectId();
const formB = new Types.ObjectId();
const formDraft = new Types.ObjectId();
const formApproved = new Types.ObjectId();
const formReturned = new Types.ObjectId();
const CRORE = 1_00_00_000;

const fixture = (): Record<string, Record<string, unknown>[]> => ({
  states: [
    { _id: ap, name: 'Andhra Pradesh' },
    { _id: kerala, name: 'Kerala' },
    // Delhi is a union territory but stays in the report, shown as "GNCT of Delhi".
    { _id: delhi, name: 'The Government of NCT of Delhi', code: 'DL', isUT: true },
    // Other union territories and the TEST STATE fixture are left out, even with data.
    { _id: chandigarh, name: 'Chandigarh', code: 'CH', isUT: true },
    { _id: testState, name: 'TEST STATE', code: 'TSS' },
  ],
  ulbs: [
    { _id: rajam, name: 'Rajam Municipality', state: ap, lgdCode: '802940', isActive: true },
    { _id: tuni, name: 'Tuni Municipality', state: ap, lgdCode: null, isActive: true },
    { _id: kochi, name: 'Kochi Municipal Corporation', state: kerala, lgdCode: 801234, isActive: true },
    { _id: ndmc, name: 'New Delhi Municipal Council', state: delhi, lgdCode: '800442', isActive: true },
    { _id: mcChandigarh, name: 'Municipal Corporation Chandigarh', state: chandigarh, isActive: true },
    { _id: testUlb, name: 'Test ULB', state: testState, isActive: true },
  ],
  years: [
    { _id: year2324, year: '2023-24' },
    { _id: year2425, year: '2024-25' },
  ],
  datacollections: [
    // API: Property Tax + Water Tax + Sewerage Tax.
    {
      ulbId: rajam,
      yearCode: '2024-25',
      isActive: true,
      status: 'ACTIVE',
      lineItems: { '11001': 2 * CRORE, '11002': CRORE, '11003': null },
    },
    // All three zero: no data, so the next source is used.
    {
      ulbId: tuni,
      yearCode: '2024-25',
      isActive: true,
      status: 'ACTIVE',
      lineItems: { '11001': 0, '11002': 0, '11003': 0 },
    },
  ],
  propertytaxopmappers: [
    // 1.18 in lakhs; form A (under review by MoHUA) is newer than form B, so its value wins.
    { ulb: tuni, year: year2425, value: '250', ptoId: formA, type: 'cuCollectIncludingCess', displayPriority: '1.18' },
    { ulb: tuni, year: year2425, value: '999', ptoId: formB, type: 'cuCollectIncludingCess', displayPriority: '1.18' },
    // A draft form is ignored.
    {
      ulb: kochi,
      year: year2324,
      value: '700',
      ptoId: formDraft,
      type: 'cuCollectIncludingCess',
      displayPriority: '1.18',
    },
    // NDMC 2024-25: the approved form (status 6) counts; the newer form in another status (3) does not.
    {
      ulb: ndmc,
      year: year2425,
      value: '100',
      ptoId: formApproved,
      type: 'cuCollectIncludingCess',
      displayPriority: '1.18',
    },
    {
      ulb: ndmc,
      year: year2425,
      value: '555',
      ptoId: formReturned,
      type: 'cuCollectIncludingCess',
      displayPriority: '1.18',
    },
  ],
  propertytaxops: [
    { _id: formA, currentFormStatus: 4, isDraft: false, modifiedAt: new Date('2025-02-01') },
    { _id: formB, currentFormStatus: 4, isDraft: false, modifiedAt: new Date('2024-02-01') },
    { _id: formDraft, currentFormStatus: 4, isDraft: true, modifiedAt: new Date('2025-02-01') },
    { _id: formApproved, currentFormStatus: 6, isDraft: false, modifiedAt: new Date('2024-02-01') },
    { _id: formReturned, currentFormStatus: 3, isDraft: false, modifiedAt: new Date('2025-02-01') },
  ],
  ledgerlogs: [
    { ulb_id: rajam, year: '2023-24', lineItems: { '11001': 3 * CRORE, '11002': null, '11003': CRORE } },
    { ulb_id: kochi, year: '2023-24', lineItems: { '11001': 5 * CRORE } },
    { ulb_id: ndmc, year: '2023-24', lineItems: { '11001': 9 * CRORE } },
    { ulb_id: mcChandigarh, year: '2023-24', lineItems: { '11001': 7 * CRORE } },
    { ulb_id: testUlb, year: '2023-24', lineItems: { '11001': 1 * CRORE } },
  ],
});

const user = (role: string, state: Types.ObjectId | null = ap): AuthUser => ({
  _id: new Types.ObjectId().toString(),
  role,
  scope: null,
  accessLevel: null,
  state,
});
const twoYears = { states: [], cities: [], years: ['2023-24', '2024-25'] };

describe('PropertyTaxReportService', () => {
  const build = async (rows = fixture()) => {
    const { db, queries } = makeDb(rows);
    const module: TestingModule = await Test.createTestingModule({
      providers: [PropertyTaxReportService, { provide: getConnectionToken(), useValue: db }],
    }).compile();
    return { service: module.get(PropertyTaxReportService), queries };
  };

  it('adds 11001 + 11002 + 11003 and takes each ULB/year from the first source that has it', async () => {
    const { service } = await build();
    const page = await service.ulbs({ ...twoYears, state: 'Andhra Pradesh' }, user('MoHUA'));

    expect(page.total).toBe(2);
    // Highest 2024-25 collection first: Rajam 3 Cr (API: 2 + 1), then Tuni 2.5 Cr (form: 250 lakh).
    expect(page.rows).toEqual([
      {
        id: rajam.toString(),
        lgdCode: '802940',
        name: 'Rajam Municipality',
        values: [4, 3],
        sources: ['Real-Time API', 'Annual Financial Statement'],
      },
      {
        id: tuni.toString(),
        lgdCode: '',
        name: 'Tuni Municipality',
        values: [null, 2.5],
        sources: ['XVFC Property Tax Form'],
      },
    ]);
  });

  it('totals each state and the whole selection per year, leaving years with no data as null', async () => {
    const { service } = await build();
    const summary = await service.summary(twoYears, user('MoHUA'));

    expect(summary.years).toEqual(['2023-24', '2024-25']);
    expect(summary.states).toEqual([
      { name: 'Andhra Pradesh', ulbCount: 2, values: [4, 5.5] },
      { name: 'GNCT of Delhi', ulbCount: 1, values: [9, 1] },
      { name: 'Kerala', ulbCount: 1, values: [5, null] },
    ]);
    expect(summary.total).toEqual({ ulbCount: 4, values: [18, 6.5] });
  });

  it('leaves out union territories (except Delhi, shown as "GNCT of Delhi") and TEST STATE', async () => {
    const { service } = await build();
    const summary = await service.summary(twoYears, user('MoHUA'));
    expect(summary.states.map((s) => s.name)).toEqual(['Andhra Pradesh', 'GNCT of Delhi', 'Kerala']);
    const options = await service.filterOptions(user('MoHUA'));
    expect(options.states.map((s) => s.name)).toEqual(['Andhra Pradesh', 'GNCT of Delhi', 'Kerala']);
    // The renamed state can be filtered to by its new name.
    const delhiOnly = await service.summary({ ...twoYears, states: ['GNCT of Delhi'] }, user('MoHUA'));
    expect(delhiOnly.states).toEqual([{ name: 'GNCT of Delhi', ulbCount: 1, values: [9, 1] }]);
  });

  it('applies the State and City filters', async () => {
    const { service } = await build();
    const summary = await service.summary({ ...twoYears, cities: ['tuni municipality'] }, user('MoHUA'));
    expect(summary.states).toEqual([{ name: 'Andhra Pradesh', ulbCount: 1, values: [null, 2.5] }]);
  });

  it('pages a state’s ULBs', async () => {
    const { service } = await build();
    const page = await service.ulbs({ ...twoYears, state: 'Andhra Pradesh', offset: 1, limit: 1 }, user('MoHUA'));
    expect(page.total).toBe(2);
    expect(page.rows.map((r) => r.name)).toEqual(['Tuni Municipality']);
  });

  it('ranks ULBs by the latest selected year that has data for the state', async () => {
    const { service } = await build();
    // 2025-26 has no data anywhere, so Andhra Pradesh is ranked by 2024-25 and Kerala by 2023-24.
    const years = ['2023-24', '2024-25', '2025-26'];
    const ap = await service.ulbs({ ...twoYears, years, state: 'Andhra Pradesh' }, user('MoHUA'));
    expect(ap.sortYear).toBe('2024-25');
    expect(ap.rows.map((r) => r.name)).toEqual(['Rajam Municipality', 'Tuni Municipality']);

    const kerala = await service.ulbs({ ...twoYears, years, state: 'Kerala' }, user('MoHUA'));
    expect(kerala.sortYear).toBe('2023-24');

    const none = await service.ulbs({ ...twoYears, years: ['2025-26'], state: 'Andhra Pradesh' }, user('MoHUA'));
    expect(none.sortYear).toBeNull();
    expect(none.rows.map((r) => r.name)).toEqual(['Rajam Municipality', 'Tuni Municipality']);
  });

  it.each(['STATE', 'XVIFC_STATE'])('limits a %s user to their own state, whatever they ask for', async (role) => {
    const { service, queries } = await build();
    const summary = await service.summary({ ...twoYears, states: ['Kerala'] }, user(role));

    expect(queries.find((q) => q.collection === 'states')?.query).toEqual({ isActive: { $ne: false }, _id: ap });
    expect(summary.states).toEqual([]);
    expect((await service.summary(twoYears, user(role))).states.map((s) => s.name)).toEqual(['Andhra Pradesh']);
  });

  it('refuses a State user whose state is not one of the report states (AP, Telangana, Kerala)', async () => {
    const { service, queries } = await build();
    const outside = user('STATE', delhi);
    await expect(service.summary(twoYears, outside)).rejects.toThrow(ForbiddenException);
    await expect(service.filterOptions(outside)).rejects.toThrow(ForbiddenException);
    await expect(service.ulbs({ ...twoYears, state: 'GNCT of Delhi' }, outside)).rejects.toThrow(ForbiddenException);
    await expect(service.buildReport(twoYears, outside)).rejects.toThrow(ForbiddenException);
    // Refused on the states lookup, before any ULB or figure is read.
    expect(new Set(queries.map((q) => q.collection))).toEqual(new Set(['states']));
    // Kerala is a report state, so its State user gets the report.
    const keralaSummary = await service.summary(twoYears, user('XVIFC_STATE', kerala));
    expect(keralaSummary.states.map((s) => s.name)).toEqual(['Kerala']);
  });

  it("gives a State user only their own state's ULBs and Excel rows", async () => {
    const { service } = await build();
    const other = await service.ulbs({ ...twoYears, state: 'Kerala' }, user('STATE'));
    expect(other.total).toBe(0);
    expect(other.rows).toEqual([]);

    const workbook = new Workbook();
    await workbook.xlsx.load((await service.buildReport(twoYears, user('STATE'))) as never);
    const sheet = workbook.getWorksheet(PROPERTY_TAX_SHEET_NAME)!;
    const names: unknown[] = [];
    sheet.eachRow((row, n) => {
      if (n >= 8 && row.getCell(4).value) names.push(row.getCell(4).value);
    });
    expect(names).toEqual(['Rajam Municipality', 'Tuni Municipality']);
  });

  it('refuses a State user whose profile has no state, before reading any data', async () => {
    const { service, queries } = await build();
    await expect(service.summary(twoYears, user('STATE', null))).rejects.toThrow(ForbiddenException);
    expect(queries).toEqual([]);
  });

  it('reads the sources once per scope and reuses them for a while', async () => {
    const { service, queries } = await build();
    await service.summary(twoYears, user('MoHUA'));
    await service.filterOptions(user('MoHUA'));
    await service.ulbs({ ...twoYears, state: 'Kerala' }, user('MoHUA'));
    await service.summary(twoYears, user('STATE'));

    expect(queries.filter((q) => q.collection === 'ledgerlogs')).toHaveLength(2);
  });

  it('offers every state/UT and ULB the table shows, including those with no figures', async () => {
    const rows = fixture();
    rows['ledgerlogs'] = [];
    const { service } = await build(rows);
    const options = await service.filterOptions(user('MoHUA'));
    // Kerala's only value was in the ledger; it is still in the table (all N/A), so it is offered too.
    expect(options.states).toEqual([
      { name: 'Andhra Pradesh', cities: ['Rajam Municipality', 'Tuni Municipality'] },
      { name: 'GNCT of Delhi', cities: ['New Delhi Municipal Council'] },
      { name: 'Kerala', cities: ['Kochi Municipal Corporation'] },
    ]);
    const summary = await service.summary(twoYears, user('MoHUA'));
    expect(options.states.map((s) => s.name)).toEqual(summary.states.map((s) => s.name));
    expect(options.years[0]).toBe('2017-18');
  });

  it('downloads the selection as the template workbook', async () => {
    const { service } = await build();
    const buffer = await service.buildReport(twoYears, user('MoHUA'));
    const workbook = new Workbook();
    await workbook.xlsx.load(buffer as never);
    const sheet = workbook.getWorksheet(PROPERTY_TAX_SHEET_NAME)!;

    expect(sheet.getCell('A4').value).toBe('- All -');
    expect(sheet.getCell('E4').value).toBe('2023-24, 2024-25');
    // States by report name: Andhra Pradesh, GNCT of Delhi, Kerala.
    const ulbNames = [8, 9, 10, 11].map((r) => sheet.getCell(r, 4).value);
    expect(ulbNames).toEqual([
      'Rajam Municipality',
      'Tuni Municipality',
      'New Delhi Municipal Council',
      'Kochi Municipal Corporation',
    ]);
    expect(sheet.getCell(10, 2).value).toBe('GNCT of Delhi');
    expect(sheet.getCell(9, 5).value).toBe('N/A');
    expect(sheet.getCell(11, 3).value).toBe(801234);
  });
});
