import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import type { AuthUser } from '../../auth/auth-user.interface';
import {
  DEFAULT_ULB_PAGE_SIZE,
  MAX_ULB_PAGE_SIZE,
  PROPERTY_TAX_REPORT_YEARS,
  REPORT_EXCLUDED_STATE_CODES,
  REPORT_EXCLUDED_STATE_NAMES,
  REPORT_STATE_DISPLAY_NAMES,
  REPORT_STATE_USER_STATES,
  REPORT_UT_CODES_KEPT,
  STATE_SCOPED_REPORT_ROLES,
} from './property-tax-report.constants';
import { buildPropertyTaxWorkbook } from './property-tax-report.excel';
import {
  loadSource,
  PROPERTY_TAX_REPORT_SOURCES,
  PropertyTaxSourceConfig,
  SourceValues,
  valueKey,
} from './property-tax-report.sources';

/** Filters chosen on the Report page. An empty list means "all". */
export interface PropertyTaxReportFilters {
  states: string[];
  cities: string[];
  years: string[];
}

export interface ReportCity {
  _id: Types.ObjectId;
  name: string;
  stateName: string;
  lgdCode: string;
}

/** One ULB's figure for every report year (₹ crore, null = N/A) and which source each came from (-1 = none). */
export interface ReportMatrixRow {
  city: ReportCity;
  values: (number | null)[];
  sourceIndexes: number[];
}

/** Every ULB in a user's scope × every report year. Filters are applied to it in memory. */
export interface ReportMatrix {
  years: string[];
  rows: ReportMatrixRow[];
}

export interface PropertyTaxReportFilterOptions {
  years: string[];
  states: { name: string; cities: string[] }[];
}

export interface PropertyTaxReportSummary {
  years: string[];
  /** Per state: its ULB count and its ULBs' total per year (null when none of them has a value). */
  states: { name: string; ulbCount: number; values: (number | null)[] }[];
  total: { ulbCount: number; values: (number | null)[] };
}

export interface PropertyTaxUlbRow {
  /** The ULB's id: unique, unlike name or LGD code. */
  id: string;
  lgdCode: string;
  name: string;
  values: (number | null)[];
  /** The sources the values came from, in priority order (empty when the ULB has no value). */
  sources: string[];
}

export interface PropertyTaxUlbPage {
  state: string;
  years: string[];
  /** ULBs of the state matching the filters (all pages). */
  total: number;
  offset: number;
  /** The year the ULBs are ranked by: the latest selected year in which any ULB of the state has a value. */
  sortYear: string | null;
  rows: PropertyTaxUlbRow[];
}

/**
 * The matrix is cached per scope (all India, or one state) for this long: building it reads every source
 * for every ULB, and the Report page asks for it several times per visit (summary, each state, download).
 */
const MATRIX_TTL_MS = 5 * 60 * 1000;

const FINANCIAL_YEAR = /^\d{4}-\d{2}$/;
const ALL_LABEL = '- All -';
const collator = new Intl.Collator('en', { sensitivity: 'base' });

// Fields read from the raw collections (projections only).
interface StateDoc {
  name?: string;
  code?: string;
  isUT?: boolean;
}
interface UlbDoc {
  name?: string;
  state?: Types.ObjectId | null;
  lgdCode?: string | number | null;
}
interface YearDoc {
  year?: string;
}

@Injectable()
export class PropertyTaxReportService {
  private readonly matrixCache = new Map<string, { expires: number; value: Promise<ReportMatrix> }>();

  constructor(@InjectConnection() private readonly db: Connection) {}

  filterOptions(user: AuthUser): Promise<PropertyTaxReportFilterOptions> {
    return this.matrix(user).then((matrix) => ({
      years: [...matrix.years],
      // Every state/UT and ULB the table shows, with or without figures, so each table row can be filtered to.
      states: groupByState(matrix.rows).map(([name, rows]) => ({
        name,
        cities: rows.map((r) => r.city.name),
      })),
    }));
  }

  /** State rows (with their ULB counts and yearly totals) and the overall total, for the selection. */
  async summary(filters: PropertyTaxReportFilters, user: AuthUser): Promise<PropertyTaxReportSummary> {
    const matrix = await this.matrix(user);
    const years = resolveYears(filters.years);
    const yearIndexes = years.map((y) => matrix.years.indexOf(y));
    const rows = selectRows(matrix, filters);
    return {
      years,
      states: groupByState(rows).map(([name, list]) => ({
        name,
        ulbCount: list.length,
        values: sumColumns(list, yearIndexes),
      })),
      total: { ulbCount: rows.length, values: sumColumns(rows, yearIndexes) },
    };
  }

  /**
   * One page of a state's ULBs, highest collection first in the state's ranking year (see `rankingYear`);
   * ULBs without a value that year after the rest, by name.
   */
  async ulbs(
    query: PropertyTaxReportFilters & { state: string; offset?: number; limit?: number },
    user: AuthUser,
  ): Promise<PropertyTaxUlbPage> {
    const state = query.state.trim();
    if (!state) throw new BadRequestException('state is required');
    const matrix = await this.matrix(user);
    const years = resolveYears(query.years);
    const yearIndexes = years.map((y) => matrix.years.indexOf(y));
    const selected = selectRows(matrix, { ...query, states: [state] });
    const sortAt = rankingYear(selected, yearIndexes);
    const sortIndex = sortAt >= 0 ? yearIndexes[sortAt] : -1;

    const rows = selected.sort((a, b) => {
      const va = sortIndex >= 0 ? (a.values[sortIndex] ?? null) : null;
      const vb = sortIndex >= 0 ? (b.values[sortIndex] ?? null) : null;
      if (va !== vb) {
        if (va === null) return 1;
        if (vb === null) return -1;
        return vb - va;
      }
      return collator.compare(a.city.name, b.city.name);
    });

    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const limit = Math.min(MAX_ULB_PAGE_SIZE, Math.max(1, Math.floor(query.limit ?? DEFAULT_ULB_PAGE_SIZE)));
    return {
      state,
      years,
      total: rows.length,
      offset,
      sortYear: sortAt >= 0 ? years[sortAt] : null,
      rows: rows.slice(offset, offset + limit).map((row) => toUlbRow(row, yearIndexes, PROPERTY_TAX_REPORT_SOURCES)),
    };
  }

  /** The Excel report for the selection: every matching ULB, grouped by state, ULBs by name. */
  async buildReport(filters: PropertyTaxReportFilters, user: AuthUser): Promise<Buffer> {
    const matrix = await this.matrix(user);
    const years = resolveYears(filters.years);
    const yearIndexes = years.map((y) => matrix.years.indexOf(y));
    const rows = selectRows(matrix, filters);

    return buildPropertyTaxWorkbook({
      years,
      statesLabel: statesLabel(matrix, isStateScoped(user) ? [] : filters.states),
      citiesLabel: citiesLabel(rows, filters.cities),
      downloadedOn: new Date(),
      sources: PROPERTY_TAX_REPORT_SOURCES,
      rows: groupByState(rows).flatMap(([stateName, list]) =>
        list.map((row) => ({ stateName, ...toUlbRow(row, yearIndexes, PROPERTY_TAX_REPORT_SOURCES) })),
      ),
    });
  }

  /** Every ULB in the user's scope with its value (and source) for every report year, cached briefly. */
  private matrix(user: AuthUser): Promise<ReportMatrix> {
    if (isStateScoped(user) && !user.state) {
      // A State user only ever gets their own state; without one there is nothing they may see.
      throw new ForbiddenException('Your state could not be determined from your profile.');
    }
    const scope = isStateScoped(user) ? `state:${user.state?.toString() ?? ''}` : 'all';
    const cached = this.matrixCache.get(scope);
    if (cached && cached.expires > Date.now()) return cached.value;

    const value = this.buildMatrix(user);
    this.matrixCache.set(scope, { expires: Date.now() + MATRIX_TTL_MS, value });
    value.catch(() => this.matrixCache.delete(scope));
    return value;
  }

  private async buildMatrix(user: AuthUser): Promise<ReportMatrix> {
    const years = [...PROPERTY_TAX_REPORT_YEARS];
    const cities = await this.findCities(user);
    if (!cities.length) return { years, rows: [] };

    const ctx = { ulbIds: cities.map((c) => c._id), years, yearIdByName: await this.yearIds(years) };
    const sourceValues = await Promise.all(PROPERTY_TAX_REPORT_SOURCES.map((s) => loadSource(this.db, s, ctx)));
    return { years, rows: mergeSources(cities, years, sourceValues) };
  }

  /**
   * Active ULBs in the user's scope: their own state for a State user, every report state for MoHUA
   * (see `isReportState`: no union territories except Delhi, no TEST STATE).
   */
  private async findCities(user: AuthUser): Promise<ReportCity[]> {
    const stateQuery: Record<string, unknown> = { isActive: { $ne: false } };
    if (isStateScoped(user)) stateQuery['_id'] = new Types.ObjectId(user.state!.toString());
    const states = await this.db
      .collection<StateDoc>('states')
      .find(stateQuery, { projection: { name: 1, code: 1, isUT: 1 } })
      .toArray()
      .then((docs) => docs.filter(isReportState));
    if (isStateScoped(user) && !states.some((s) => STATE_USER_STATE_KEYS.has(normalize(s.name ?? '')))) {
      // Same rule as the frontend menu: State users outside these states don't get the report.
      throw new ForbiddenException('The Property Tax report is not available for your state.');
    }
    if (!states.length) return [];
    const stateNameById = new Map(states.map((s) => [s._id.toString(), reportStateName(s)]));

    const ulbs = await this.db
      .collection<UlbDoc>('ulbs')
      .find(
        { isActive: true, state: { $in: states.map((s) => s._id) } },
        { projection: { name: 1, state: 1, lgdCode: 1 } },
      )
      .toArray();

    return ulbs
      .map((u) => ({
        _id: u._id,
        name: (u.name ?? '').trim(),
        stateName: stateNameById.get(u.state?.toString() ?? '') ?? '',
        lgdCode: u.lgdCode === null || u.lgdCode === undefined ? '' : String(u.lgdCode).trim(),
      }))
      .sort((a, b) => collator.compare(a.stateName, b.stateName) || collator.compare(a.name, b.name));
  }

  private async yearIds(years: string[]): Promise<Map<string, Types.ObjectId>> {
    const docs = await this.db
      .collection<YearDoc>('years')
      .find({ year: { $in: years } }, { projection: { year: 1 } })
      .toArray();
    return new Map(docs.map((d) => [d.year ?? '', d._id]));
  }
}

/** States only (no union territories except Delhi), and never the TEST STATE fixture. */
export function isReportState(state: StateDoc): boolean {
  const code = (state.code ?? '').trim().toUpperCase();
  const name = (state.name ?? '').trim().toLowerCase();
  if (REPORT_EXCLUDED_STATE_CODES.includes(code) || REPORT_EXCLUDED_STATE_NAMES.includes(name)) return false;
  return state.isUT !== true || REPORT_UT_CODES_KEPT.includes(code);
}

/** The name the report shows for a state (e.g. "GNCT of Delhi"). */
export function reportStateName(state: StateDoc): string {
  const code = (state.code ?? '').trim().toUpperCase();
  return REPORT_STATE_DISPLAY_NAMES[code] ?? (state.name ?? '').trim();
}

const STATE_USER_STATE_KEYS = new Set(REPORT_STATE_USER_STATES.map(normalize));

function isStateScoped(user: AuthUser): boolean {
  return STATE_SCOPED_REPORT_ROLES.includes(user.role);
}

/** The selected year(s) the report covers, or the report's default range when none is selected. */
export function resolveYears(selected: string[]): string[] {
  const known = new Set<string>(PROPERTY_TAX_REPORT_YEARS);
  const chosen = selected.filter((y) => FINANCIAL_YEAR.test(y) && known.has(y));
  return chosen.length ? [...new Set(chosen)].sort() : [...PROPERTY_TAX_REPORT_YEARS];
}

/** For every city and year, the value from the first source (in priority order) that has one. */
export function mergeSources(cities: ReportCity[], years: string[], sourceValues: SourceValues[]): ReportMatrixRow[] {
  return cities.map((city) => {
    const values: (number | null)[] = [];
    const sourceIndexes: number[] = [];
    for (const year of years) {
      const key = valueKey(city._id, year);
      const index = sourceValues.findIndex((v) => v.has(key));
      sourceIndexes.push(index);
      values.push(index === -1 ? null : (sourceValues[index].get(key) ?? null));
    }
    return { city, values, sourceIndexes };
  });
}

/** The matrix rows matching the State and City filters (names compared case-insensitively). */
export function selectRows(matrix: ReportMatrix, filters: Pick<PropertyTaxReportFilters, 'states' | 'cities'>) {
  const states = new Set(filters.states.map(normalize).filter(Boolean));
  const cities = new Set(filters.cities.map(normalize).filter(Boolean));
  // City names repeat across states: with states picked, a city only matches inside them.
  return matrix.rows.filter(
    (row) =>
      (!states.size || states.has(normalize(row.city.stateName))) &&
      (!cities.size || cities.has(normalize(row.city.name))),
  );
}

/** Rows grouped by state name, states sorted (rows keep their order). */
export function groupByState(rows: ReportMatrixRow[]): [string, ReportMatrixRow[]][] {
  const byState = new Map<string, ReportMatrixRow[]>();
  for (const row of rows) {
    const list = byState.get(row.city.stateName) ?? [];
    list.push(row);
    byState.set(row.city.stateName, list);
  }
  return [...byState].sort(([a], [b]) => collator.compare(a, b));
}

/**
 * STATE / UT in the workbook header, from the filter (not the rows returned), per the template's Export Logic:
 * "- All -" with no State filter or every state picked; up to 3 names; otherwise the first two "(+ N more)".
 * A State user's report is always their own state.
 */
export function statesLabel(matrix: ReportMatrix, picked: string[]): string {
  const universe = groupByState(matrix.rows).map(([name]) => name);
  if (!picked.length) return universe.length === 1 ? universe[0] : ALL_LABEL;
  const canonical = new Map(universe.map((name) => [name.trim().toLowerCase(), name]));
  const names = [...new Set(picked.map((name) => canonical.get(name.trim().toLowerCase()) ?? name.trim()))];
  if (universe.length > 1 && names.length >= universe.length && names.every((n) => universe.includes(n))) {
    return ALL_LABEL;
  }
  return names.length <= 3 ? names.join(', ') : `${names.slice(0, 2).join(', ')} (+ ${names.length - 2} more)`;
}

/**
 * Position (in `yearIndexes`) of the year to rank ULBs by: the selected year in which the most rows have a
 * value, the later year on a tie; -1 when no row has any value. Recent years are often filled in by only a
 * few ULBs, and ranking by such a year would push the largest ULBs (which have no figure yet) to the end.
 */
export function rankingYear(rows: ReportMatrixRow[], yearIndexes: number[]): number {
  let best = -1;
  let bestCount = 0;
  yearIndexes.forEach((index, at) => {
    const count = rows.filter((row) => row.values[index] !== null && row.values[index] !== undefined).length;
    if (count > 0 && count >= bestCount) {
      best = at;
      bestCount = count;
    }
  });
  return best;
}

/** The picked cities that the selection holds, for the Excel header: 1–3 names, else "A, B (+ N more)". */
export function citiesLabel(rows: ReportMatrixRow[], picked: string[]): string {
  if (!picked.length) return '';
  const names = [...new Set(rows.map((row) => row.city.name))].sort((a, b) => collator.compare(a, b));
  return names.length <= 3 ? names.join(', ') : `${names.slice(0, 2).join(', ')} (+ ${names.length - 2} more)`;
}

/** The total per selected year, or null for a year where no row has a value. */
export function sumColumns(rows: ReportMatrixRow[], yearIndexes: number[]): (number | null)[] {
  return yearIndexes.map((index) => {
    let total: number | null = null;
    for (const row of rows) {
      const value = row.values[index];
      if (value !== null && value !== undefined) total = (total ?? 0) + value;
    }
    return total;
  });
}

export function toUlbRow(
  row: ReportMatrixRow,
  yearIndexes: number[],
  sources: PropertyTaxSourceConfig[],
): PropertyTaxUlbRow {
  const used = new Set(yearIndexes.map((i) => row.sourceIndexes[i] ?? -1).filter((i) => i >= 0));
  return {
    id: String(row.city._id),
    lgdCode: row.city.lgdCode,
    name: row.city.name,
    values: yearIndexes.map((i) => row.values[i] ?? null),
    sources: [...used].sort((a, b) => a - b).map((i) => sources[i].label),
  };
}

function normalize(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}
