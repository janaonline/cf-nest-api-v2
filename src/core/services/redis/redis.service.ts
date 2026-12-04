import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import Redis, { Redis as RedisClient } from 'ioredis';

/**
 * KEYS[i] must hold ARGV[i] for every i; then all are deleted. Returns the keys' remaining TTLs in ms
 * (read before deleting; -1 when a key had no expiry) if claimed, or 0 if not.
 */
const CLAIM_ALL_SCRIPT = `
for i = 1, #KEYS do
  if redis.call('GET', KEYS[i]) ~= ARGV[i] then return 0 end
end
local ttls = {}
for i = 1, #KEYS do
  ttls[i] = redis.call('PTTL', KEYS[i])
  redis.call('DEL', KEYS[i])
end
return ttls
`;

/** INCR KEYS[1]; give it an expiry of ARGV[1] seconds whenever it has none. Returns the new count. */
const INCR_WITH_TTL_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) == -1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count
`;

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private client: RedisClient;

  constructor(private readonly config: ConfigService) {}

  onModuleInit() {
    const redisUrl = this.config.get<string>('REDIS_URL');
    if (!redisUrl) {
      throw new Error('REDIS_URL is not set');
    }

    // this.client = new Redis({
    //   host: this.config.get<string>('REDIS_HOST'),
    //   port: this.config.get<number>('REDIS_PORT'),
    //   password: this.config.get<string>('REDIS_PASSWORD'),
    // });
    this.client = new Redis(redisUrl);
    this.client.on('connect', () => {
      console.log('Connected to Redis');
    });
    this.client.on('error', (err) => {
      console.error('Redis error:', err);
    });
  }

  onModuleDestroy() {
    this.client.quit();
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: any, ttl?: number): Promise<void> {
    const data = typeof value === 'string' ? value : JSON.stringify(value);
    ttl ? await this.client.set(key, data, 'EX', ttl) : await this.client.set(key, data);
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  /** Seconds remaining before `key` expires, or -1/-2 per Redis TTL semantics (no expiry / no key). */
  async ttl(key: string): Promise<number> {
    return this.client.ttl(key);
  }

  async incr(key: string): Promise<number> {
    return this.client.incr(key);
  }

  async expire(key: string, ttl: number): Promise<void> {
    await this.client.expire(key, ttl);
  }

  /** True when `key` currently holds exactly `value`. Read-only. */
  async valueEquals(key: string, value: string): Promise<boolean> {
    return (await this.client.get(key)) === value;
  }

  /**
   * Atomically deletes every key in `keys`, but only if each one holds its matching entry in `values`.
   * Both-or-nothing. Returns each key's remaining TTL in ms at the moment it was claimed (-1 for no
   * expiry), so a caller can put a key back with `restoreIfAbsent`; returns null when nothing was claimed.
   * Lets one caller "use up" one-time values (e.g. OTP verification tokens) with no race between callers.
   */
  async claimAll(keys: string[], values: string[]): Promise<number[] | null> {
    if (!keys.length || keys.length !== values.length) return null;
    const result = await this.client.eval(CLAIM_ALL_SCRIPT, keys.length, ...keys, ...values);
    return Array.isArray(result) ? result.map(Number) : null;
  }

  /**
   * Puts a claimed value back only if nothing newer was written to `key` since. `ttlMs` must be the time
   * the value has left NOW (its original expiry from `claimAll` minus the time spent since), so the value
   * never outlives its original expiry. A ttlMs of 0 or less writes nothing; -1 (no expiry) writes it
   * without one.
   */
  async restoreIfAbsent(key: string, value: string, ttlMs: number): Promise<void> {
    if (ttlMs === -1) {
      await this.client.set(key, value, 'NX');
    } else if (ttlMs > 0) {
      await this.client.set(key, value, 'PX', ttlMs, 'NX');
    }
  }

  /**
   * Takes a short lock: sets `key` to a random token only if it is free, expiring after `ttlMs` so a
   * crashed holder never blocks for long. Returns the token (pass it to `releaseLock`), or null if taken.
   */
  async acquireLock(key: string, ttlMs: number): Promise<string | null> {
    const token = randomBytes(16).toString('hex');
    const ok = await this.client.set(key, token, 'PX', ttlMs, 'NX');
    return ok === 'OK' ? token : null;
  }

  /** Releases a lock only if it still holds this caller's token (never someone else's after expiry). */
  async releaseLock(key: string, token: string): Promise<void> {
    await this.claimAll([key], [token]);
  }

  /**
   * Atomic INCR that also gives the key an expiry of `ttlSeconds` whenever it has none (first increment,
   * or a key that somehow lost its expiry), so a counter can never become permanent. Returns the count.
   */
  async incrWithTtl(key: string, ttlSeconds: number): Promise<number> {
    return Number(await this.client.eval(INCR_WITH_TTL_SCRIPT, 1, key, ttlSeconds));
  }

  /** Deletes every key matching `pattern` (Redis SCAN glob syntax). Returns how many keys were actually deleted. */
  async delByPattern(pattern: string): Promise<number> {
    let cursor = '0';
    let deleted = 0;
    do {
      const [nextCursor, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = nextCursor;
      if (keys.length) {
        deleted += await this.client.del(...keys);
      }
    } while (cursor !== '0');
    return deleted;
  }
}
