import { HttpService } from '@nestjs/axios';
import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { DALGO_FILTER_COLUMNS, DEFAULT_DALGO_SUPERSET_URL } from './property-tax-report.constants';

/** Values selected in the dashboard's filter bar. An empty list means that filter is not set. */
export interface DashboardFilters {
  states: string[];
  cities: string[];
  years: string[];
}

interface NativeFilterMask {
  extraFormData?: { filters?: { col?: unknown; op?: unknown; val?: unknown }[] };
}

interface PermalinkResponse {
  state?: { dataMask?: Record<string, NativeFilterMask | undefined> };
}

/**
 * Reads the filters a user has selected on the embedded Dalgo dashboard.
 *
 * Dalgo's Superset (5.0) cannot report its filters to the host page, but the page can ask it for a
 * permalink of the current view, and a permalink stores those filters. Browsers can't read it
 * (Dalgo sends no CORS headers), so the API reads it here with the dashboard's guest token.
 */
@Injectable()
export class DalgoPermalinkService {
  private readonly logger = new Logger(DalgoPermalinkService.name);

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
  ) {}

  async readFilters(permalinkKey: string, guestToken: string): Promise<DashboardFilters> {
    const base = (this.config.get<string>('DALGO_SUPERSET_URL') || DEFAULT_DALGO_SUPERSET_URL).replace(/\/+$/, '');
    try {
      const response = await firstValueFrom(
        this.http.get<PermalinkResponse>(`${base}/api/v1/dashboard/permalink/${encodeURIComponent(permalinkKey)}`, {
          headers: { 'X-GuestToken': guestToken },
          timeout: 15_000,
        }),
      );
      return extractDashboardFilters(response.data);
    } catch (error) {
      this.logger.warn(`Could not read Dalgo permalink ${permalinkKey}: ${(error as Error).message}`);
      throw new BadGatewayException('Could not read the dashboard filters. Please reload the dashboard and try again.');
    }
  }
}

/** Collects the IN-filter values per dataset column from a permalink's data mask. */
export function extractDashboardFilters(permalink: PermalinkResponse | null | undefined): DashboardFilters {
  const byColumn = new Map<string, Set<string>>();
  for (const mask of Object.values(permalink?.state?.dataMask ?? {})) {
    for (const filter of mask?.extraFormData?.filters ?? []) {
      if (typeof filter?.col !== 'string' || filter.op !== 'IN' || !Array.isArray(filter.val)) continue;
      const values = byColumn.get(filter.col) ?? new Set<string>();
      for (const value of filter.val) {
        if (typeof value === 'string' && value.trim()) values.add(value.trim());
      }
      byColumn.set(filter.col, values);
    }
  }
  const list = (column: string) => [...(byColumn.get(column) ?? [])];
  return {
    states: list(DALGO_FILTER_COLUMNS.state),
    cities: list(DALGO_FILTER_COLUMNS.city),
    years: list(DALGO_FILTER_COLUMNS.year),
  };
}
