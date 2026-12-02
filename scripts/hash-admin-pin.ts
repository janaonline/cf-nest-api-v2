/**
 * Prints the bcrypt hash of a 6-digit admin security PIN, to paste into the server's `.env` as
 * ADMIN_ACTION_PIN_HASH (then restart the API). See src/module/xvi-fc/common/services/admin-action-pin.service.ts.
 *
 * The PIN is read from a hidden prompt (or from piped stdin), never from a command-line argument, so it does not end
 * up in the shell's history file. Only the printed hash goes into `.env`.
 *
 * Usage:
 *   npm run hash:admin-pin                    # then type the PIN at the hidden prompt
 *   <pin source> | npm run hash:admin-pin     # non-interactive, e.g. from a secrets manager
 */
import * as bcrypt from 'bcrypt';

/** Reads one line from stdin without echoing it when stdin is a terminal. */
function readPin(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve, reject) => {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk: string) => (data += chunk));
      stdin.on('end', () => resolve(data.split(/\r?\n/)[0] ?? ''));
      stdin.on('error', reject);
    });
  }

  process.stdout.write('Enter the 6-digit admin PIN (hidden): ');
  return new Promise((resolve) => {
    let pin = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const onData = (key: string) => {
      for (const ch of key) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(pin);
          return;
        }
        if (ch === '\u0003') process.exit(130); // Ctrl+C
        if (ch === '\u007f' || ch === '\b') pin = pin.slice(0, -1);
        else pin += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  const pin = (await readPin()).trim();
  if (!/^\d{6}$/.test(pin)) throw new Error('The PIN must be exactly 6 digits.');
  const hash = await bcrypt.hash(pin, 12);
  console.log(`ADMIN_ACTION_PIN_HASH=${hash}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
