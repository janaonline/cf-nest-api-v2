import { UnrecoverableError } from 'bullmq';

/** FastAPI failures a retry cannot fix: quota / resources exhausted, or no table in the PDF. */
const NO_RETRY = /exhaust|no tables?\b/i;

/** The error to throw for a failed FastAPI job; `UnrecoverableError` stops BullMQ from retrying it. */
export function digitizationError(message: string): Error {
  return NO_RETRY.test(message) ? new UnrecoverableError(message) : new Error(message);
}
