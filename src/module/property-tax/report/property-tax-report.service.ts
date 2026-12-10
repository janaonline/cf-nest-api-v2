import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import type { AuthUser } from '../../auth/auth-user.interface';
import { DashboardFilters } from './dalgo-permalink.service';
import { PROPERTY_TAX_REPORT_YEARS, STATE_SCOPED_REPORT_ROLES } from './property-tax-report.constants';
import { buildPropertyTaxWorkbook, PropertyTaxReportRow } from './property-tax-report.excel';
import {
  loadSource,
  PROPERTY_TAX_REPORT_SOURCES,
  PropertyTaxSourceConfig,
  SourceValues,
  valueKey,
} from './property-tax-report.sources';

export interface ReportCity {
  _id: Types.ObjectId;
  name: string;
  stateName: string;
  censusCode?: string | null;
  sbCode?: string | null;
  population?: number | null;
}

/**
 * What the Data Hub filter bar offers, mirroring Dalgo's own filter bar: only states and cities that
 * have Property Tax data, each city with the years it has data for (so Year and City narrow each other
 * the way Dalgo's cascading filters do), plus the dashboard's Indicator and Revenue/Expenditure values.
 */
export interface PropertyTaxReportFilterOptions {
  years: string[];
  /** `cities[].years` are indexes into `years`. */
  states: { name: string; cities: { name: string; years: number[] }[] }[];
  indicators: string[];
  headsOfAccount: string[];
}

/** Filter options are cached per scope for this long (they only change when new data arrives). */
const FILTER_OPTIONS_TTL_MS = 10 * 60 * 1000;

/** Head of account per major-code prefix, as the dashboard's dbt model derives it. */
const HEAD_OF_ACCOUNT_BY_PREFIX: Record<string, string> = {
  '1': 'Revenue',
  '2': 'Expenditure',
  '3': 'Liability',
  '4': 'Asset',
};

const FINANCIAL_YEAR = /^\d{4}-\d{2}$/;

// Fields read from the raw collections (projections only).
interface StateDoc {
  name?: string;
}
interface UlbDoc {
  name?: string;
  state?: Types.ObjectId | null;
  censusCode?: string | null;
  sbCode?: string | null;
  population?: unknown;
}
interface YearDoc {
  year?: string;
}
interface LineItemLegendDoc {
  name?: string;
  majorCode?: string | number;
  nmamCode?: string | number;
}

@Injectable()
export class PropertyTaxReportService {
  private readonly optionsCache = new Map<
    string,
    { expires: number; value: Promise<PropertyTaxReportFilterOptions> }
  >();

  constructor(@InjectConnection() private readonly db: Connection) {}

  /** The Excel report for the cities and years the dashboard filters select, within the user's own scope. */
  async buildReport(filters: DashboardFilters, user: AuthUser): Promise<Buffer> {
    const years = resolveYears(filters.years);
    const cities = await this.findCities(filters, user);
    if (!cities.length) return buildPropertyTaxWorkbook([]);

    const ctx = {
      ulbIds: cities.map((c) => c._id),
      years,
      yearIdByName: await this.yearIds(years),
    };
    const sourceValues = await Promise.all(PROPERTY_TAX_REPORT_SOURCES.map((s) => loadSource(this.db, s, ctx)));
    return buildPropertyTaxWorkbook(mergeSources(cities, years, PROPERTY_TAX_REPORT_SOURCES, sourceValues));
  }

  /** Filter bar options within the user's scope (cached briefly — computing them reads every source). */
  filterOptions(user: AuthUser): Promise<PropertyTaxReportFilterOptions> {
    const scope = STATE_SCOPED_REPORT_ROLES.includes(user.role) ? `state:${user.state?.toString() ?? ''}` : 'all';
    const cached = this.optionsCache.get(scope);
    if (cached && cached.expires > Date.now()) return cached.value;

    const value = this.computeFilterOptions(user);
    this.optionsCache.set(scope, { expires: Date.now() + FILTER_OPTIONS_TTL_MS, value });
    value.catch(() => this.optionsCache.delete(scope));
    return value;
  }

  private async computeFilterOptions(user: AuthUser): Promise<PropertyTaxReportFilterOptions> {
    const years = [...PROPERTY_TAX_REPORT_YEARS];
    const [cities, legends] = await Promise.all([
      this.findCities({ states: [], cities: [], years: [] }, user),
      this.db
        .collection<LineItemLegendDoc>('lineitemslegends')
        .find({ isActive: { $ne: false } }, { projection: { name: 1, majorCode: 1, nmamCode: 1 } })
        .toArray(),
    ]);

    let sourceValues: SourceValues[] = [];
    if (cities.length) {
      const ctx = { ulbIds: cities.map((c) => c._id), years, yearIdByName: await this.yearIds(years) };
      sourceValues = await Promise.all(PROPERTY_TAX_REPORT_SOURCES.map((s) => loadSource(this.db, s, ctx)));
    }

    return {
      years,
      states: citiesWithData(cities, years, sourceValues),
      ...dashboardIndicators(legends),
    };
  }

  private async findCities(filters: DashboardFilters, user: AuthUser): Promise<ReportCity[]> {
    const stateQuery: Record<string, unknown> = { isActive: { $ne: false } };
    if (STATE_SCOPED_REPORT_ROLES.includes(user.role)) {
      // A State user only ever gets their own state, whatever the State filter says.
      if (!user.state) throw new ForbiddenException('Your state could not be determined from your profile.');
      stateQuery['_id'] = new Types.ObjectId(user.state.toString());
    } else if (filters.states.length) {
      stateQuery['name'] = { $in: filters.states.map((n) => n.trim()) };
    }
    const states = await this.db
      .collection<StateDoc>('states')
      .find(stateQuery, { projection: { name: 1 } })
      .toArray();
    if (!states.length) return [];
    const stateNameById = new Map(states.map((s) => [s._id.toString(), s.name ?? '']));

    const ulbQuery: Record<string, unknown> = { isActive: true, state: { $in: states.map((s) => s._id) } };
    if (filters.cities.length) ulbQuery['name'] = { $in: filters.cities.map((n) => n.trim()) };
    const ulbs = await this.db
      .collection<UlbDoc>('ulbs')
      .find(ulbQuery, { projection: { name: 1, state: 1, censusCode: 1, sbCode: 1, population: 1 } })
      .toArray();

    return ulbs
      .map((u) => ({
        _id: u._id,
        name: u.name ?? '',
        stateName: stateNameById.get(u.state?.toString() ?? '') ?? '',
        censusCode: u.censusCode ?? null,
        sbCode: u.sbCode ?? null,
        population: typeof u.population === 'number' ? u.population : null,
      }))
      .sort((a, b) => a.stateName.localeCompare(b.stateName) || a.name.localeCompare(b.name));
  }

  private async yearIds(years: string[]): Promise<Map<string, Types.ObjectId>> {
    const docs = await this.db
      .collection<YearDoc>('years')
      .find({ year: { $in: years } }, { projection: { year: 1 } })
      .toArray();
    return new Map(docs.map((d) => [d.year ?? '', d._id]));
  }
}

/** The dashboard's selected year(s), or the report's default range when none is selected. */
export function resolveYears(selected: string[]): string[] {
  const chosen = selected.filter((y) => FINANCIAL_YEAR.test(y));
  return chosen.length ? [...new Set(chosen)].sort() : [...PROPERTY_TAX_REPORT_YEARS];
}

/** One row per city per year, taking the value from the first source (in priority order) that has one. */
export function mergeSources(
  cities: ReportCity[],
  years: string[],
  sources: PropertyTaxSourceConfig[],
  sourceValues: SourceValues[],
): PropertyTaxReportRow[] {
  const rows: PropertyTaxReportRow[] = [];
  for (const city of cities) {
    for (const year of years) {
      const key = valueKey(city._id, year);
      const index = sourceValues.findIndex((values) => values.has(key));
      rows.push({
        cityCode: city.censusCode || city.sbCode || '',
        stateName: city.stateName,
        cityName: city.name,
        population: city.population ?? null,
        year,
        source: index === -1 ? '' : sources[index].label,
        valueInCrore: index === -1 ? null : (sourceValues[index].get(key) ?? null),
      });
    }
  }
  return rows;
}

/** States (sorted) with their cities that have a value in any source, each with the year indexes it has data for. */
export function citiesWithData(
  cities: ReportCity[],
  years: string[],
  sourceValues: SourceValues[],
): PropertyTaxReportFilterOptions['states'] {
  const byState = new Map<string, { name: string; years: number[] }[]>();
  for (const city of cities) {
    const withData = years
      .map((year, index) => (sourceValues.some((v) => v.has(valueKey(city._id, year))) ? index : -1))
      .filter((index) => index >= 0);
    if (!withData.length) continue;
    const list = byState.get(city.stateName) ?? [];
    list.push({ name: city.name, years: withData });
    byState.set(city.stateName, list);
  }
  const collator = new Intl.Collator('en', { sensitivity: 'base' });
  return [...byState]
    .sort(([a], [b]) => collator.compare(a, b))
    .map(([name, list]) => ({ name, cities: list.sort((a, b) => collator.compare(a.name, b.name)) }));
}

/**
 * The dashboard's Indicator values (each major head's name, sentence-cased as Dalgo's dbt model does)
 * and Revenue/Expenditure values (from the major-code prefixes in use), ordered as Dalgo lists them.
 */
export function dashboardIndicators(
  legends: LineItemLegendDoc[],
): Pick<PropertyTaxReportFilterOptions, 'indicators' | 'headsOfAccount'> {
  const indicators = new Set<string>();
  const heads = new Set<string>();
  for (const legend of legends) {
    const major = String(legend.majorCode ?? '').trim();
    if (!major || String(legend.nmamCode ?? '').trim() !== major) continue;
    const name = (legend.name ?? '').trim().toLowerCase();
    if (name) indicators.add(name.charAt(0).toUpperCase() + name.slice(1));
    const head = HEAD_OF_ACCOUNT_BY_PREFIX[major.charAt(0)];
    if (head) heads.add(head);
  }
  const collator = new Intl.Collator('en', { sensitivity: 'base', ignorePunctuation: true });
  return {
    indicators: [...indicators].sort((a, b) => collator.compare(a, b)),
    // Dalgo lists this filter in descending order (Revenue before Expenditure).
    headsOfAccount: [...heads].sort((a, b) => collator.compare(b, a)),
  };
}
