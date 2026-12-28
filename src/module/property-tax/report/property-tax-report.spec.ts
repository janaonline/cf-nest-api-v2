import { Workbook } from 'exceljs';
import { Types } from 'mongoose';
import { PROPERTY_TAX_REPORT_YEARS } from './property-tax-report.constants';
import { buildPropertyTaxWorkbook, PROPERTY_TAX_SHEET_NAME } from './property-tax-report.excel';
import {
  citiesLabel,
  mergeSources,
  rankingYear,
  ReportCity,
  ReportMatrix,
  resolveYears,
  statesLabel,
  sumColumns,
  toUlbRow,
} from './property-tax-report.service';
import {
  PROPERTY_TAX_REPORT_SOURCES,
  SourceValues,
  sumLineItems,
  toAmount,
  valueKey,
} from './property-tax-report.sources';

describe('Property Tax report', () => {
  describe('resolveYears', () => {
    it('uses the default range when no year is selected', () => {
      expect(resolveYears([])).toEqual([...PROPERTY_TAX_REPORT_YEARS]);
      expect(resolveYears([])[0]).toBe('2017-18');
      expect(resolveYears([]).at(-1)).toBe('2026-27');
    });

    it('uses only the selected years the report covers, sorted and without repeats', () => {
      expect(resolveYears(['2024-25', 'bad', '2019-20', '2024-25', '2010-11'])).toEqual(['2019-20', '2024-25']);
    });
  });

  describe('toAmount', () => {
    it('treats blank, non-numeric and (when configured) zero values as missing', () => {
      expect(toAmount(null, true)).toBeNull();
      expect(toAmount('', true)).toBeNull();
      expect(toAmount('abc', true)).toBeNull();
      expect(toAmount(0, true)).toBeNull();
      expect(toAmount(0, false)).toBe(0);
      expect(toAmount('1,234.5', true)).toBe(1234.5);
    });
  });

  describe('sumLineItems', () => {
    const codes = ['11001', '11002', '11003'];

    it('adds Property Tax, Water Tax and Sewerage Tax, counting a missing code as 0', () => {
      expect(sumLineItems({ '11001': 100, '11002': '50', '11003': null }, codes, true)).toBe(150);
      expect(sumLineItems({ '11003': 7 }, codes, true)).toBe(7);
    });

    it('is missing when no code has a value, or when they add up to a zero placeholder', () => {
      expect(sumLineItems({}, codes, true)).toBeNull();
      expect(sumLineItems(undefined, codes, true)).toBeNull();
      expect(sumLineItems({ '11001': 0, '11002': 0 }, codes, true)).toBeNull();
      expect(sumLineItems({ '11001': 0, '11002': 0 }, codes, false)).toBe(0);
    });
  });

  it('uses API, then Excel upload, then the form, then AFS, with the form read from 1.18 under MoHUA review', () => {
    expect(PROPERTY_TAX_REPORT_SOURCES.map((s) => s.label)).toEqual([
      'Real-Time API',
      'ULB Data Hub (Excel Upload)',
      'XVFC Property Tax Form',
      'Annual Financial Statement',
    ]);
    const form = PROPERTY_TAX_REPORT_SOURCES[2];
    expect(form.kind === 'xvfcPropertyTaxForm' && form.displayPriority).toBe('1.18');
    expect(form.kind === 'xvfcPropertyTaxForm' && form.formStatuses).toEqual([4, 6]);
  });

  describe('statesLabel (Export Logic)', () => {
    const states = ['Andhra Pradesh', 'Delhi', 'Karnataka', 'Kerala', 'Telangana'];
    const matrix = (names: string[]): ReportMatrix => ({
      years: [],
      rows: names.map((stateName, i) => ({
        city: { _id: new Types.ObjectId(), name: `ULB ${i}`, stateName, lgdCode: '' },
        values: [],
        sourceIndexes: [],
      })),
    });

    it('shows "- All -" with no State filter or every state picked', () => {
      expect(statesLabel(matrix(states), [])).toBe('- All -');
      expect(statesLabel(matrix(states), [...states].reverse())).toBe('- All -');
    });

    it('shows up to three names, then the first two and the rest as a count', () => {
      expect(statesLabel(matrix(states), ['delhi'])).toBe('Delhi');
      expect(statesLabel(matrix(states), ['Delhi', 'Karnataka', 'Kerala'])).toBe('Delhi, Karnataka, Kerala');
      expect(statesLabel(matrix(states), ['Delhi', 'Karnataka', 'Kerala', 'Telangana'])).toBe(
        'Delhi, Karnataka (+ 2 more)',
      );
    });

    it('uses the filter even when it returns no rows, and a State user’s own state', () => {
      expect(statesLabel(matrix(states), ['Goa'])).toBe('Goa');
      expect(statesLabel(matrix(['Kerala', 'Kerala']), [])).toBe('Kerala');
    });
  });

  describe('mergeSources / sumColumns / toUlbRow', () => {
    const city: ReportCity = { _id: new Types.ObjectId(), name: 'Rajam', stateName: 'Andhra Pradesh', lgdCode: '1' };
    const other: ReportCity = { ...city, _id: new Types.ObjectId(), name: 'Tuni' };
    const years = ['2023-24', '2024-25', '2025-26'];
    const api: SourceValues = new Map([[valueKey(city._id, '2024-25'), 4]]);
    const afs: SourceValues = new Map([
      [valueKey(city._id, '2023-24'), 2],
      [valueKey(city._id, '2024-25'), 99],
      [valueKey(other._id, '2023-24'), 1],
    ]);
    const rows = mergeSources([city, other], years, [api, new Map<string, number>(), new Map<string, number>(), afs]);

    it('takes each value from the highest-priority source that has it, else null', () => {
      expect(rows[0].values).toEqual([2, 4, null]);
      expect(rows[0].sourceIndexes).toEqual([3, 0, -1]);
    });

    it('totals the selected years, null where no ULB has a value', () => {
      expect(sumColumns(rows, [0, 1, 2])).toEqual([3, 4, null]);
    });

    it('lists the sources a row used, in priority order', () => {
      expect(toUlbRow(rows[0], [0, 1], PROPERTY_TAX_REPORT_SOURCES).sources).toEqual([
        'Real-Time API',
        'Annual Financial Statement',
      ]);
      expect(toUlbRow(rows[0], [2], PROPERTY_TAX_REPORT_SOURCES)).toEqual({
        id: city._id.toString(),
        lgdCode: '1',
        name: 'Rajam',
        values: [null],
        sources: [],
      });
    });
  });

  describe('rankingYear', () => {
    const row = (values: (number | null)[]) =>
      ({
        city: { _id: new Types.ObjectId(), name: 'x', stateName: 'S', lgdCode: '' },
        values,
        sourceIndexes: [],
      }) as never;

    it('ranks by the year with figures for the most ULBs, not a sparse latest year', () => {
      // Like Telangana: only one ULB has 2026-27, every ULB has 2024-25.
      const rows = [row([5, 6, 7]), row([1, 2, null]), row([3, 4, null])];
      expect(rankingYear(rows, [0, 1, 2])).toBe(1);
    });

    it('takes the later year on a tie, and -1 when nothing has figures', () => {
      expect(rankingYear([row([1, 2]), row([3, 4])], [0, 1])).toBe(1);
      expect(rankingYear([row([null, null])], [0, 1])).toBe(-1);
    });
  });

  describe('citiesLabel', () => {
    const rows = ['Kochi', 'Adoor', 'Thrissur', 'Aluva'].map(
      (name) => ({ city: { _id: new Types.ObjectId(), name, stateName: 'Kerala', lgdCode: '' } }) as never,
    );
    it('is empty without a City filter, else lists 1–3 names or "A, B (+ N more)"', () => {
      expect(citiesLabel(rows, [])).toBe('');
      expect(citiesLabel(rows.slice(0, 1), ['Kochi'])).toBe('Kochi');
      expect(citiesLabel(rows, ['x'])).toBe('Adoor, Aluva (+ 2 more)');
    });
  });

  describe('buildPropertyTaxWorkbook', () => {
    const load = async (buffer: Buffer) => {
      const workbook = new Workbook();
      await workbook.xlsx.load(buffer as never);
      return workbook;
    };

    it('writes the template layout: glossary, title block, header, rows grouped by state', async () => {
      const workbook = await load(
        await buildPropertyTaxWorkbook({
          years: ['2023-24', '2024-25'],
          statesLabel: 'Andhra Pradesh, Chhattisgarh',
          downloadedOn: new Date('2026-12-23T20:00:00Z'), // 24 Dec in India
          sources: PROPERTY_TAX_REPORT_SOURCES,
          rows: [
            {
              stateName: 'Andhra Pradesh',
              lgdCode: '802965',
              name: 'Narasapur',
              values: [8.63, null],
              sources: ['Real-Time API'],
            },
            { stateName: 'Andhra Pradesh', lgdCode: '080123', name: 'Tuni', values: [1.23456, 2], sources: [] },
            {
              stateName: 'Chhattisgarh',
              lgdCode: '',
              name: 'Bhilai',
              values: [4.2, 4.9],
              sources: ['Annual Financial Statement'],
            },
          ],
        }),
      );

      expect(workbook.worksheets.map((s) => s.name)).toEqual(['Glossary', PROPERTY_TAX_SHEET_NAME]);
      const glossary = workbook.getWorksheet('Glossary')!;
      expect(glossary.getCell('A1').value).toBe('Data Source');
      expect(glossary.getCell('A2').value).toBe('Real-Time API');
      expect(glossary.getCell(7, 1).text).toContain('Property Tax, Water Tax and Sewerage Tax');

      const sheet = workbook.getWorksheet(PROPERTY_TAX_SHEET_NAME)!;
      // Logo as in the template: "city" in brand blue, "finance" in slate, on the grey band; emblem by the ministry.
      expect(sheet.getCell('A1').text).toBe('cityfinance');
      const logo = (sheet.getCell('A1').value as { richText: { text: string; font: { color: { argb: string } } }[] })
        .richText;
      expect(logo.map((part) => [part.text, part.font.color.argb])).toEqual([
        ['city', 'FF00A9E0'],
        ['finance', 'FF4A5E71'],
      ]);
      expect(sheet.getCell('D1').text).toContain('Ministry of Housing and Urban Affairs');
      expect(sheet.getImages()).toHaveLength(1);
      expect(sheet.getCell('A2').value).toBe('Property Tax Collection Data');
      expect(sheet.getCell('A3').value).toBe('STATE / UT');
      expect(sheet.getCell('A4').value).toBe('Andhra Pradesh, Chhattisgarh');
      expect(sheet.getCell('E3').value).toBe('FINANCIAL YEAR(S)');
      expect(sheet.getCell('G3').value).toBe('DOWNLOADED ON');
      expect((sheet.getCell('G4').value as Date).toISOString().slice(0, 10)).toBe('2026-12-24');
      expect(sheet.getCell('A5').value).toBe('N/A: No Data Available');
      expect(sheet.getCell('A6').value).toBe(' AMOUNTS IN ₹ CRORE');
      expect(sheet.getRow(7).values).toEqual([
        undefined,
        'Sl. No.',
        'State Name',
        'LGD Code',
        'ULB Name',
        '2023-24',
        '2024-25',
        'Source',
      ]);
      expect(sheet.getRow(8).values).toEqual([
        undefined,
        1,
        'Andhra Pradesh',
        802965,
        'Narasapur',
        8.63,
        'N/A',
        'Real-Time API',
      ]);
      // Full precision, so Excel's 2-decimal display rounds like the Report page (49.18499 stays 49.18).
      expect(sheet.getCell('E9').value).toBe(1.23456);
      // No LGD code: the cell is empty, not empty text.
      expect(sheet.getCell('C10').value).toBeNull();
      // The logo never wraps, and columns A + B are wide enough for it on one line.
      expect(sheet.getCell('A1').alignment.wrapText).toBeFalsy();
      expect((sheet.getColumn(1).width ?? 0) + (sheet.getColumn(2).width ?? 0)).toBeGreaterThanOrEqual(30);
      // Year columns have one fixed width, whatever the amounts.
      expect([sheet.getColumn(5).width, sheet.getColumn(6).width]).toEqual([11, 11]);
      expect(sheet.getCell('G9').value).toBe('N/A');
      // An LGD code with a leading zero stays text, so the zero is kept.
      expect(sheet.getCell('C9').value).toBe('080123');
      // The state name spans its ULBs.
      expect(sheet.getCell('B9').isMerged).toBe(true);
      expect(sheet.getCell('B9').master.address).toBe('B8');
      expect(sheet.getCell('B10').value).toBe('Chhattisgarh');
      expect(sheet.getCell('E8').numFmt).toContain('#,##0.00');
      expect(sheet.views[0]).toEqual(expect.objectContaining({ state: 'frozen', ySplit: 7 }));
    });

    it('names the picked cities on a line under the states', async () => {
      const workbook = await load(
        await buildPropertyTaxWorkbook({
          years: ['2024-25'],
          statesLabel: 'Andhra Pradesh',
          citiesLabel: 'Guntur Municipal Corporation',
          downloadedOn: new Date(),
          sources: PROPERTY_TAX_REPORT_SOURCES,
          rows: [],
        }),
      );
      expect(workbook.getWorksheet(PROPERTY_TAX_SHEET_NAME)!.getCell('A4').value).toBe(
        'Andhra Pradesh\nULB: Guntur Municipal Corporation',
      );
    });

    it('writes each amount unrounded, so Excel shows the same 2 decimals as the Report page', async () => {
      const value = 12349999.9999 / 1_00_00_000; // ₹12,349,999.9999 = 1.23499999999 crore: shows 1.23
      const workbook = await load(
        await buildPropertyTaxWorkbook({
          years: ['2024-25'],
          statesLabel: 'Kerala',
          downloadedOn: new Date(),
          sources: PROPERTY_TAX_REPORT_SOURCES,
          rows: [{ stateName: 'Kerala', lgdCode: '801234', name: 'Kochi', values: [value], sources: [] }],
        }),
      );
      expect(workbook.getWorksheet(PROPERTY_TAX_SHEET_NAME)!.getCell('E8').value).toBe(value);
    });

    it('says so when nothing matches', async () => {
      const workbook = await load(
        await buildPropertyTaxWorkbook({
          years: ['2024-25'],
          statesLabel: 'Kerala',
          downloadedOn: new Date(),
          sources: PROPERTY_TAX_REPORT_SOURCES,
          rows: [],
        }),
      );
      expect(workbook.getWorksheet(PROPERTY_TAX_SHEET_NAME)!.getCell('A8').value).toBe(
        'No ULBs match the selected filters.',
      );
    });
  });
});
