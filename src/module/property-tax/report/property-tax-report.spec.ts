import { Workbook } from 'exceljs';
import { Types } from 'mongoose';
import { extractDashboardFilters } from './dalgo-permalink.service';
import { PROPERTY_TAX_REPORT_YEARS } from './property-tax-report.constants';
import { buildPropertyTaxWorkbook } from './property-tax-report.excel';
import {
  citiesWithData,
  dashboardIndicators,
  mergeSources,
  ReportCity,
  resolveYears,
} from './property-tax-report.service';
import { PROPERTY_TAX_REPORT_SOURCES, SourceValues, toAmount, valueKey } from './property-tax-report.sources';

describe('Property Tax report', () => {
  describe('extractDashboardFilters', () => {
    it('reads the State, City and Year selections from a permalink data mask', () => {
      const filters = extractDashboardFilters({
        state: {
          dataMask: {
            'NATIVE_FILTER-state': {
              extraFormData: { filters: [{ col: 'state', op: 'IN', val: ['Andhra Pradesh', 'Kerala'] }] },
            },
            'NATIVE_FILTER-city': {
              extraFormData: { filters: [{ col: 'ulb', op: 'IN', val: ['Rajam Municipality'] }] },
            },
            'NATIVE_FILTER-year': { extraFormData: { filters: [{ col: 'year', op: 'IN', val: ['2023-24'] }] } },
            'NATIVE_FILTER-unset': { extraFormData: {} },
          },
        },
      });
      expect(filters).toEqual({
        states: ['Andhra Pradesh', 'Kerala'],
        cities: ['Rajam Municipality'],
        years: ['2023-24'],
      });
    });

    it('treats a missing or empty data mask as no filters', () => {
      expect(extractDashboardFilters({})).toEqual({ states: [], cities: [], years: [] });
      expect(extractDashboardFilters(null)).toEqual({ states: [], cities: [], years: [] });
    });

    it('ignores other columns and non-IN operators', () => {
      const filters = extractDashboardFilters({
        state: {
          dataMask: {
            a: { extraFormData: { filters: [{ col: 'headOfAccount', op: 'IN', val: ['Revenue'] }] } },
            b: { extraFormData: { filters: [{ col: 'state', op: '==', val: 'Kerala' }] } },
          },
        },
      });
      expect(filters).toEqual({ states: [], cities: [], years: [] });
    });
  });

  describe('resolveYears', () => {
    it('uses the default range when no year is selected', () => {
      expect(resolveYears([])).toEqual([...PROPERTY_TAX_REPORT_YEARS]);
      expect(resolveYears([])[0]).toBe('2017-18');
      expect(resolveYears([]).at(-1)).toBe('2026-27');
    });

    it('uses only the selected valid years', () => {
      expect(resolveYears(['2024-25', 'bad', '2019-20', '2024-25'])).toEqual(['2019-20', '2024-25']);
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

  describe('mergeSources', () => {
    const rajam: ReportCity = {
      _id: new Types.ObjectId(),
      name: 'Rajam Municipality',
      stateName: 'Andhra Pradesh',
      censusCode: '802940',
      population: 42197,
    };
    const chimakurthy: ReportCity = {
      _id: new Types.ObjectId(),
      name: 'Chimakurthy Town Panchayat',
      stateName: 'Andhra Pradesh',
      censusCode: null,
      sbCode: '900098',
      population: 30332,
    };
    const years = ['2019-20', '2020-21', '2021-22'];

    it('takes each value from the highest-priority source that has it, else N/A', () => {
      const realTime: SourceValues = new Map([[valueKey(rajam._id, '2019-20'), 4.9]]);
      const xvfc: SourceValues = new Map([
        [valueKey(rajam._id, '2019-20'), 99], // lower priority: ignored
        [valueKey(rajam._id, '2020-21'), 20.77],
      ]);
      const afs: SourceValues = new Map([[valueKey(chimakurthy._id, '2021-22'), 5.66]]);

      const excelUpload: SourceValues = new Map();
      const rows = mergeSources([rajam, chimakurthy], years, PROPERTY_TAX_REPORT_SOURCES, [
        realTime,
        excelUpload,
        xvfc,
        afs,
      ]);

      expect(rows.map((r) => [r.cityName, r.year, r.source, r.valueInCrore])).toEqual([
        ['Rajam Municipality', '2019-20', 'Real-Time API', 4.9],
        ['Rajam Municipality', '2020-21', 'XVFC Property Tax Form', 20.77],
        ['Rajam Municipality', '2021-22', '', null],
        ['Chimakurthy Town Panchayat', '2019-20', '', null],
        ['Chimakurthy Town Panchayat', '2020-21', '', null],
        ['Chimakurthy Town Panchayat', '2021-22', 'Annual Financial Statement', 5.66],
      ]);
    });

    it('uses the census code, falling back to the SBM code', () => {
      const rows = mergeSources(
        [rajam, chimakurthy],
        ['2019-20'],
        PROPERTY_TAX_REPORT_SOURCES,
        PROPERTY_TAX_REPORT_SOURCES.map(() => new Map<string, number>()),
      );
      expect(rows.map((r) => r.cityCode)).toEqual(['802940', '900098']);
    });

    it('labels values uploaded through the ULB Data Hub Excel upload separately from the API', () => {
      const excelUpload: SourceValues = new Map([[valueKey(rajam._id, '2019-20'), 3.2]]);
      const none: SourceValues = new Map();
      const rows = mergeSources([rajam], ['2019-20'], PROPERTY_TAX_REPORT_SOURCES, [none, excelUpload, none, none]);
      expect(rows[0]).toEqual(expect.objectContaining({ source: 'ULB Data Hub (Excel Upload)', valueInCrore: 3.2 }));
    });
  });

  describe('filter options', () => {
    const city = (name: string, stateName: string): ReportCity => ({ _id: new Types.ObjectId(), name, stateName });

    it('keeps only cities with data, with the year indexes they have data for, states and cities sorted', () => {
      const rajam = city('Rajam Municipality', 'Andhra Pradesh');
      const adoni = city('Adoni Municipality', 'Andhra Pradesh');
      const kochi = city('Kochi Municipal Corporation', 'Kerala');
      const noData = city('Empty Town', 'Goa');
      const years = ['2023-24', '2024-25'];
      const states = citiesWithData([kochi, rajam, adoni, noData], years, [
        new Map([[valueKey(rajam._id, '2024-25'), 1]]),
        new Map([
          [valueKey(adoni._id, '2023-24'), 1],
          [valueKey(kochi._id, '2024-25'), 1],
        ]),
      ]);
      expect(states).toEqual([
        {
          name: 'Andhra Pradesh',
          cities: [
            { name: 'Adoni Municipality', years: [0] },
            { name: 'Rajam Municipality', years: [1] },
          ],
        },
        { name: 'Kerala', cities: [{ name: 'Kochi Municipal Corporation', years: [1] }] },
      ]);
    });

    it('builds the Indicator and Revenue/Expenditure values the way Dalgo shows them', () => {
      const { indicators, headsOfAccount } = dashboardIndicators([
        { name: 'Tax Revenue', majorCode: '110', nmamCode: '110' },
        { name: 'Property Tax', majorCode: '110', nmamCode: '11001' }, // not a major head
        { name: 'Interest & Finance Expenses', majorCode: '240', nmamCode: '240' },
        { name: 'Interest Earned', majorCode: '171', nmamCode: '171' },
      ]);
      expect(indicators).toEqual(['Interest earned', 'Interest & finance expenses', 'Tax revenue']);
      expect(headsOfAccount).toEqual(['Revenue', 'Expenditure']);
    });
  });

  describe('buildPropertyTaxWorkbook', () => {
    it('writes the template layout: title row, header row, data rows and the N/A note', async () => {
      const buffer = await buildPropertyTaxWorkbook([
        {
          cityCode: '802940',
          stateName: 'Andhra Pradesh',
          cityName: 'Rajam Municipality',
          population: 42197,
          year: '2017-18',
          source: 'XVFC Property Tax Form',
          valueInCrore: 16.91971234,
        },
        {
          cityCode: '900098',
          stateName: 'Andhra Pradesh',
          cityName: 'Chimakurthy Town Panchayat',
          population: 30332,
          year: '2020-21',
          source: '',
          valueInCrore: null,
        },
      ]);

      const workbook = new Workbook();
      await workbook.xlsx.load(buffer as never);
      const sheet = workbook.getWorksheet('Property Tax')!;

      expect(sheet.getCell('A1').value).toBe('Ministry of Housing and Urban Affairs');
      expect(sheet.getCell('D1').value).toBe('Property Tax Data (₹Cr.)');
      expect(sheet.getCell('H1').value).toBe('cityfinance');
      expect(sheet.getCell('J1').value).toBe('*N/A: No Data Available');
      expect(sheet.getRow(2).values).toEqual([
        undefined,
        'S No.',
        'City Code',
        'State name',
        'City name',
        'Census 2011 Population',
        'Source',
        'Year',
        'Property Tax',
      ]);
      expect(sheet.getRow(3).values).toEqual([
        undefined,
        1,
        802940,
        'Andhra Pradesh',
        'Rajam Municipality',
        42197,
        'XVFC Property Tax Form',
        '2017-18',
        16.9197,
      ]);
      expect(sheet.getCell('H3').numFmt).toBe('#,##0.00');
      expect(sheet.getCell('H4').value).toBe('N/A');
      expect(sheet.getCell('F4').value).toBeFalsy();
      expect(sheet.rowCount).toBe(4);
    });
  });
});
