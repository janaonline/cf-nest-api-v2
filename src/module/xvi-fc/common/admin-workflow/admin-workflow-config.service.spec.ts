import { NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import { AdminWorkflowConfigService } from './admin-workflow-config.service';

describe('AdminWorkflowConfigService', () => {
  const formJsonId = new Types.ObjectId();
  const limits = { RETURN_TO_ULB: { fromStatuses: [8], toStatuses: [4] } };
  const build = (doc: unknown) => {
    const formJsonService = {
      findActiveByDesignYearAndFormId: jest.fn(() =>
        doc instanceof Error ? Promise.reject(doc) : Promise.resolve(doc),
      ),
    };
    return { service: new AdminWorkflowConfigService(formJsonService as never), formJsonService };
  };

  it('falls back to the default labels and offers no actions when the formjson does not exist', async () => {
    const { service } = build(new NotFoundException());

    const labelOf = await service.getStatusLabelResolver(32, 'year');
    const { actions, formJsonId: id } = await service.getActions(32, 'year', limits);

    expect(labelOf(FORM_STATUS.RETURNED_BY_STATE)).toBe('Returned by State');
    expect(actions).toEqual([]);
    expect(id).toBeNull();
  });

  it('applies configured labels and returns the formjson id with the parsed actions', async () => {
    const { service } = build({
      _id: formJsonId,
      adminWorkflow: {
        statusLabels: { 4: 'Returned' },
        actions: [{ action: 'RETURN_TO_ULB', label: 'Return to ULB', fromStatuses: [8], toStatus: 4 }],
      },
    });

    const { actions, labelOf, formJsonId: id } = await service.getActions(32, 'year', limits);

    expect(id).toBe(String(formJsonId));
    expect(actions).toHaveLength(1);
    expect(labelOf(4)).toBe('Returned');
    expect(labelOf(8)).toBe('Approved by State');
  });

  it('logs each config problem once per process, not on every read', async () => {
    const { service } = build({ _id: formJsonId, adminWorkflow: { statusLabels: { 99: 'X' } } });
    const warn = jest
      .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
      .mockImplementation();

    await service.getStatusLabels(32, 'year');
    await service.getStatusLabels(32, 'year');

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('falls back to default labels when the lookup fails (labels are display only)', async () => {
    const { service } = build(new Error('redis down'));
    await expect(service.getStatusLabels(32, 'year')).resolves.toEqual({});
    const labelOf = await service.getStatusLabelResolver(32, 'year');
    expect(labelOf(4)).toBe('Returned by State');
  });

  it('still fails getActions on a lookup error: no action runs on unknown config', async () => {
    const { service } = build(new Error('redis down'));
    await expect(service.getActions(32, 'year', {})).rejects.toThrow('redis down');
  });
});
