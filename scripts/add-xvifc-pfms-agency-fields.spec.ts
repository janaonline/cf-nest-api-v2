import type { FieldConfig } from 'src/module/xvi-fc/common/types/field-config.type';
import { withPfmsAgencyFields } from './add-xvifc-pfms-agency-fields';

const field = (key: string, extra: Partial<FieldConfig> = {}): FieldConfig =>
  ({ key, label: key, formFieldType: 'text', ...extra }) as FieldConfig;

describe('withPfmsAgencyFields (TS-1442 formjson 33 migration)', () => {
  const existing = [
    field('ifscCode'),
    field('bankDetails.name'),
    field('accountNumber'),
    field('confirmAccountNumber'),
    field('proofFile'),
  ];

  it('puts the three agency fields first, in the left column, and the bank fields in the right column', () => {
    const next = withPfmsAgencyFields(existing);

    expect(next?.map((f) => [f.key, f.column])).toEqual([
      ['agencyUniqueId', 'start'],
      ['agencyName', 'start'],
      ['slsCode', 'start'],
      ['ifscCode', 'end'],
      ['bankDetails.name', undefined],
      ['accountNumber', 'end'],
      ['confirmAccountNumber', 'end'],
      ['proofFile', undefined],
    ]);
    expect(next?.find((f) => f.key === 'slsCode')?.hintText).toContain('Ask your State DMA');
  });

  it('is re-runnable: a second run changes nothing', () => {
    const once = withPfmsAgencyFields(existing) ?? [];

    expect(withPfmsAgencyFields(once)).toBeNull();
  });

  it('keeps an agency field that is already there (e.g. edited copy) and adds only the missing ones', () => {
    const edited = field('agencyName', { label: 'Edited label', column: 'start' });
    const next = withPfmsAgencyFields([edited, ...existing]) ?? [];

    expect(next.filter((f) => f.key === 'agencyName')).toEqual([edited]);
    expect(next.map((f) => f.key).slice(0, 3)).toEqual(['agencyUniqueId', 'slsCode', 'agencyName']);
  });
});
