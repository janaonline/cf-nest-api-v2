import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { RedisService } from 'src/core/services/redis/redis.service';
import {
  MOHUA_CLAIM_LETTERS_INSTALLMENT,
  MOHUA_ULB_ELIGIBILITY_GENERATION_TTL_SECONDS,
} from './mohua-claim-letters.constants';
import { istDay, toIsoDay } from 'src/module/xvi-fc/common/utils/row-expiry.util';

const logger = new Logger('MohuaUlbEligibilityCache');

/** The key's env part, shared by the page and every clear so they never drift apart. */
export function mohuaUlbEligibilityCacheEnv(config: ConfigService): string {
  return config.get<string>('NODE_ENV') ?? 'production';
}

/**
 * v8: rows carry `autoFormIds` (v6) and the Elected Body term `flags` / `details` (v7), and cells say "Newly Formed
 * ULB" (v8); bump the version when the cached row shape or cell text changes. Ids are lower-cased: the route accepts
 * upper-case hex, and the clears build the key from `String(ObjectId)`. The IST day ends it, since a term's flag
 * changes at midnight.
 */
export function mohuaUlbEligibilityCacheKey(env: string, stateId: string, yearId: string): string {
  const ids = `${stateId.toLowerCase()}:${yearId.toLowerCase()}`;
  return `mohuaUlbEligibility:v8:${env}:${ids}:${MOHUA_CLAIM_LETTERS_INSTALLMENT}:${toIsoDay(istDay())}`;
}

/** Bumped by every clear; a build caches its rows only if this is unchanged since it started. */
function generationKey(cacheKey: string): string {
  return `${cacheKey}:gen`;
}

/** `null` when never cleared; `undefined` when Redis fails (logged), which the caller must treat as a change. */
export async function readMohuaUlbEligibilityGeneration(
  redis: RedisService,
  cacheKey: string,
): Promise<string | null | undefined> {
  try {
    return await redis.get(generationKey(cacheKey));
  } catch (error) {
    logger.warn(`ULB eligibility generation read failed for ${cacheKey}: ${(error as Error).message}`);
    return undefined;
  }
}

/**
 * Drops one State's cached check after a MoHUA decision commits (an SO approve or return, an exemption decision), so
 * the page's next open is fresh. Not awaited: the decision is already saved, and a Redis outage must not hold its
 * response. A Redis error is logged and the page keeps its 15 minutes or Refresh.
 */
export function clearMohuaUlbEligibilityCache(redis: RedisService, env: string, stateId: string, yearId: string): void {
  const key = mohuaUlbEligibilityCacheKey(env, stateId, yearId);
  const gen = generationKey(key);
  const bump = redis.incr(gen).then(() => redis.expire(gen, MOHUA_ULB_ELIGIBILITY_GENERATION_TTL_SECONDS));
  Promise.all([bump, redis.del(key)]).catch((error: unknown) => {
    logger.warn(`ULB eligibility cache clear failed for ${stateId}/${yearId}: ${(error as Error).message}`);
  });
}
