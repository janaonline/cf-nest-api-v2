import { HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { RedisService } from 'src/core/services/redis/redis.service';

/** Wrong PINs allowed before the admin is locked out of PIN-protected actions. */
export const ADMIN_PIN_MAX_ATTEMPTS = 5;
/** How long the lockout lasts, and the window the wrong tries are counted in. */
export const ADMIN_PIN_LOCK_SECONDS = 15 * 60;

const PIN_FORMAT = /^\d{6}$/;
const KEY_PREFIX = 'adminActionPin';

/**
 * A shared 6-digit security PIN an ADMIN must type to confirm a sensitive action (first use: adding or removing a
 * State-wise document exemption, TS-1398). Only a bcrypt hash of the PIN is configured, in `ADMIN_ACTION_PIN_HASH`
 * (made with `npm run hash:admin-pin -- <pin>`); the PIN itself is never stored. Checked on the server, so the action
 * cannot be done by calling the API without it.
 *
 * - Not configured → every protected action is refused (503); a missing setup never silently turns the check off.
 * - Wrong PIN → 422 with the tries left (never 403: the UI logs the user out on any 403).
 * - ADMIN_PIN_MAX_ATTEMPTS wrong tries within ADMIN_PIN_LOCK_SECONDS → that admin is locked out for
 *   ADMIN_PIN_LOCK_SECONDS. Counted per user in Redis, so guessing through the million PINs is not practical.
 */
@Injectable()
export class AdminActionPinService {
  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {}

  async assertValid(userId: string, pin: string | null | undefined): Promise<void> {
    const hash = this.config.get<string>('ADMIN_ACTION_PIN_HASH')?.trim();
    if (!hash) {
      throw new ServiceUnavailableException('The security PIN is not configured on the server. Contact the tech team.');
    }

    const lockKey = `${KEY_PREFIX}:lock:${userId}`;
    const failKey = `${KEY_PREFIX}:fails:${userId}`;
    const lockedFor = await this.redis.ttl(lockKey);
    if (lockedFor > 0) throw this.lockedError(lockedFor);

    const value = (pin ?? '').trim();
    if (PIN_FORMAT.test(value) && (await bcrypt.compare(value, hash))) {
      // Another request may have hit the lockout while bcrypt ran: the lock wins over a late correct PIN.
      const lockedNow = await this.redis.ttl(lockKey);
      if (lockedNow > 0) throw this.lockedError(lockedNow);
      await this.redis.del(failKey);
      return;
    }

    const fails = await this.redis.incr(failKey);
    if (fails === 1) await this.redis.expire(failKey, ADMIN_PIN_LOCK_SECONDS);
    if (fails >= ADMIN_PIN_MAX_ATTEMPTS) {
      await this.redis.set(lockKey, '1', ADMIN_PIN_LOCK_SECONDS);
      await this.redis.del(failKey);
      throw this.lockedError(ADMIN_PIN_LOCK_SECONDS);
    }
    const left = ADMIN_PIN_MAX_ATTEMPTS - fails;
    throw new HttpException(`Incorrect security PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.`, 422);
  }

  private lockedError(seconds: number): HttpException {
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    return new HttpException(
      `Too many incorrect PINs. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`,
      422,
    );
  }
}
