import { ServiceUnavailableException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AnnualAccountWorkflowAdapter, PICKABLE_DOCS_UNREADABLE_MESSAGE } from './annual-account-workflow.adapter';

describe('AnnualAccountWorkflowAdapter.pickableDocIds', () => {
  const record = {
    yearId: new Types.ObjectId(),
    documents: [
      { docId: 'balance-sheet', currentUpload: { uploadId: 'u1' } },
      { docId: 'notes', currentUpload: { uploadId: 'u2' } },
    ],
  };
  const adapterWith = (findActive: jest.Mock) =>
    new AnnualAccountWorkflowAdapter(
      'audited',
      {} as never,
      {} as never,
      { findActiveByDesignYearAndFormId: findActive } as never,
      {} as never,
    );

  it('offers only the uploaded documents the form json marks required', async () => {
    const adapter = adapterWith(
      jest.fn().mockResolvedValue({ data: [{ key: 'balance-sheet' }, { key: 'notes', required: false }] }),
    );
    await expect(adapter.pickableDocIds(record as never)).resolves.toEqual(['balance-sheet']);
  });

  it('refuses rather than offering optional documents when the settings cannot be read', async () => {
    const adapter = adapterWith(jest.fn().mockRejectedValue(new Error('formjson down')));
    const attempt = adapter.pickableDocIds(record as never);
    await expect(attempt).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(attempt).rejects.toThrow(PICKABLE_DOCS_UNREADABLE_MESSAGE);
  });
});
