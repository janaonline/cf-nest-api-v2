/**
 * Prints the bcrypt hash of a 6-digit admin security PIN, to paste into the server's `.env` as
 * ADMIN_ACTION_PIN_HASH (then restart the API). Only the hash is stored anywhere; the PIN never is.
 * See src/module/xvi-fc/common/services/admin-action-pin.service.ts.
 *
 * Usage:
 *   npm run hash:admin-pin -- 482915
 */
import * as bcrypt from 'bcrypt';

async function main() {
  const pin = (process.argv[2] ?? '').trim();
  if (!/^\d{6}$/.test(pin)) throw new Error('Give the PIN as exactly 6 digits, e.g. npm run hash:admin-pin -- 482915');
  const hash = await bcrypt.hash(pin, 12);
  console.log(`ADMIN_ACTION_PIN_HASH=${hash}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
