import { Job } from 'bullmq';
import { randomUUID } from 'crypto';

/**
 * The `request_id` sent to FastAPI, which is its idempotency key. Saved on the BullMQ job the first time, so a retry
 * of the same job gets the FastAPI job already running instead of starting (and paying for) another one.
 */
export async function ensureRequestId<T extends { requestId?: string }>(job: Job<T>): Promise<string> {
  if (job.data.requestId) return job.data.requestId;
  const date = new Date().toISOString().split('T')[0].replace(/-/g, '');
  const requestId = `req-${date}-${randomUUID().replace(/-/g, '').substring(0, 12)}`;
  await job.updateData({ ...job.data, requestId });
  return requestId;
}
