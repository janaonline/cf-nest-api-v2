/**
 * TS-1442: adds the PFMS agency fields (Agency Unique ID, Agency Name, SLS Code mapped to) to the top of every active
 * Bank Account (PFMS) formjson (formId 33), in the left-hand column, and moves IFSC / account number / re-enter into
 * the right-hand column. The field definitions come from PFMS_AGENCY_FIELDS, so the script and the code never drift.
 *
 * Forms submitted before this change keep working: the fields are simply empty on them until the support team fills
 * them (the ULB page shows them read-only with a note; only a form the ULB can still edit must fill them in).
 *
 * Afterwards clears the FormJson Redis cache (no TTL, so a stale copy would be served forever): every
 * `formJson:<NODE_ENV>:*` key. Skip that with `--no-cache-clear` and call
 * DELETE xvi-fc/admin/cache/form-json?formId=33 instead (plain DELETE xvi-fc/admin/cache does not touch FormJson).
 *
 * Re-runnable: a field that is already there is left as it is, and a document with nothing to change is reported as
 * up to date.
 *
 * Usage:
 *   npm run migrate:xvifc-pfms-agency-fields                    # apply + clear cache
 *   npm run migrate:xvifc-pfms-agency-fields -- --dry-run       # report only, writes nothing
 *   npm run migrate:xvifc-pfms-agency-fields -- --no-cache-clear
 */
// The field definitions import the submit DTO, whose class-validator decorators need reflect-metadata.
import 'reflect-metadata';
import 'dotenv/config';
import Redis from 'ioredis';
import mongoose from 'mongoose';
import type { FieldConfig } from 'src/module/xvi-fc/common/types/field-config.type';
import {
  BANK_ACCOUNT_END_COLUMN_KEYS,
  BANK_ACCOUNT_FORM_ID,
  PFMS_AGENCY_FIELDS,
} from 'src/module/xvi-fc/ulb/bank-account/constants/bank-account-form.constants';

const FORMJSON_COLLECTION = 'formjsons';
const CACHE_NAMESPACE = 'formJson';

interface FormJsonDoc {
  _id: mongoose.Types.ObjectId;
  design_year?: mongoose.Types.ObjectId;
  data?: FieldConfig[];
}

/**
 * The formjson's fields with the agency fields first (only those missing) and the bank fields put in the right-hand
 * column. Returns null when nothing would change.
 */
export function withPfmsAgencyFields(data: FieldConfig[]): FieldConfig[] | null {
  const present = new Set(data.map((field) => field.key));
  const missing = PFMS_AGENCY_FIELDS.filter((field) => !present.has(field.key));
  const endKeys: readonly string[] = BANK_ACCOUNT_END_COLUMN_KEYS;
  const needsColumn = data.some((field) => endKeys.includes(field.key) && field.column !== 'end');
  if (!missing.length && !needsColumn) return null;
  return [
    ...missing.map((field) => ({ ...field })),
    ...data.map((field) => (endKeys.includes(field.key) ? { ...field, column: 'end' as const } : field)),
  ];
}

async function applyChanges(dryRun: boolean): Promise<void> {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not set');
  await mongoose.connect(uri, { dbName: process.env.MONGO_DB_NAME });
  const forms = mongoose.connection.db!.collection<FormJsonDoc>(FORMJSON_COLLECTION);

  const docs = await forms
    .find({ formId: BANK_ACCOUNT_FORM_ID, isActive: true })
    .project<FormJsonDoc>({ design_year: 1, data: 1 })
    .toArray();
  if (!docs.length) console.log(`formId ${BANK_ACCOUNT_FORM_ID}: no active document — nothing to do`);

  let changed = 0;
  let conflicts = 0;
  for (const doc of docs) {
    const next = withPfmsAgencyFields(doc.data ?? []);
    const label = `formId ${BANK_ACCOUNT_FORM_ID} ${String(doc._id)} (year ${String(doc.design_year)})`;
    if (!next) {
      console.log(`${label}: already up to date`);
      continue;
    }
    console.log(
      `${label}: ${next.length - (doc.data?.length ?? 0)} field(s) added, bank fields set to the right column`,
    );
    if (!dryRun) {
      // Write only if the field list is still the one read above, so an admin's edit made meanwhile is never lost.
      const { matchedCount } = await forms.updateOne({ _id: doc._id, data: doc.data }, { $set: { data: next } });
      if (!matchedCount) {
        console.warn(`${label}: changed while the script ran — skipped. Re-run the script.`);
        conflicts += 1;
        continue;
      }
    }
    changed += 1;
  }

  console.log(dryRun ? `Dry run — ${changed} document(s) would change.` : `Updated ${changed} document(s).`);
  await mongoose.disconnect();
  if (conflicts) process.exitCode = 1;
}

async function clearFormJsonCache(): Promise<void> {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    console.warn(
      'REDIS_URL is not set — cache NOT cleared. Call DELETE xvi-fc/admin/cache/form-json?formId=33 before relying on the change.',
    );
    // MongoDB is updated but the old form is still served from the cache, so the run is not finished.
    process.exitCode = 1;
    return;
  }
  const pattern = `${CACHE_NAMESPACE}:${process.env.NODE_ENV ?? 'production'}:*`;
  const redis = new Redis(redisUrl);
  try {
    let cursor = '0';
    let deleted = 0;
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = next;
      if (keys.length) deleted += await redis.del(...keys);
    } while (cursor !== '0');
    console.log(`Cleared ${deleted} FormJson cache key(s) matching ${pattern}.`);
  } finally {
    redis.disconnect();
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  await applyChanges(dryRun);
  if (dryRun || process.argv.includes('--no-cache-clear')) return;
  await clearFormJsonCache();
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
