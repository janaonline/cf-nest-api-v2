import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { SaveStateDepartmentDto, SaveStatePfmsDto } from './state-profile.dto';

describe('State profile DTOs', () => {
  it('upper-cases the SLS Code and removes spaces, and allows only letters and digits', () => {
    const ok = plainToInstance(SaveStatePfmsDto, { slsCode: ' ap 99 90 ' });
    expect(ok.slsCode).toBe('AP9990');
    expect(validateSync(ok)).toHaveLength(0);

    expect(validateSync(plainToInstance(SaveStatePfmsDto, { slsCode: 'AP-9990' }))).toHaveLength(1);
    expect(validateSync(plainToInstance(SaveStatePfmsDto, { slsCode: '   ' }))).toHaveLength(1);
  });

  it('trims the department fields, lower-cases the email and rejects a bad email or short values', () => {
    const ok = plainToInstance(SaveStateDepartmentDto, {
      departmentName: '  MAUD Department ',
      departmentEmail: ' DMA@AP.gov.in ',
      departmentAddress: ' Vijayawada, Andhra Pradesh ',
    });
    expect(ok).toMatchObject({ departmentName: 'MAUD Department', departmentEmail: 'dma@ap.gov.in' });
    expect(validateSync(ok)).toHaveLength(0);

    const bad = plainToInstance(SaveStateDepartmentDto, {
      departmentName: 'AB',
      departmentEmail: 'nope',
      departmentAddress: '',
    });
    expect(
      validateSync(bad)
        .map((e) => e.property)
        .sort(),
    ).toEqual(['departmentAddress', 'departmentEmail', 'departmentName']);
  });
});
