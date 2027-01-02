import { UnrecoverableError } from 'bullmq';
import { digitizationError } from './digitization-failure';

describe('digitizationError', () => {
  it.each([
    'FastAPI job x failed: 429 RESOURCE_EXHAUSTED',
    'FastAPI job x failed: Gemini returned no tables for this document.',
    'FastAPI job x failed: No table found',
  ])('does not retry: %s', (message) => {
    expect(digitizationError(message)).toBeInstanceOf(UnrecoverableError);
  });

  it('retries anything else', () => {
    expect(digitizationError('FastAPI job x failed: connection reset')).not.toBeInstanceOf(UnrecoverableError);
  });
});
