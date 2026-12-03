import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCopRegistrationDto } from './create-cop-registration.dto';

const valid = () => ({
  name: 'Asha Rao',
  qualification: 'Chartered Accountant',
  icaiMembershipNo: '012345',
  stateId: '64b7f0c2a1b2c3d4e5f60718',
  city: 'Pune',
  expertise: ['Audit'],
  yearsOfExperience: 12,
  ulbsWorkedWith: 'Pune MC',
  workDescription: 'x'.repeat(50),
  mobile: '98765 43210',
  email: '  Asha@Example.COM ',
  consent: true,
  consentVersion: '2026-12-02',
  mobileVerificationToken: 'a'.repeat(48),
  emailVerificationToken: 'b'.repeat(48),
});

async function errorsFor(body: Record<string, unknown>): Promise<string[]> {
  const dto = plainToInstance(CreateCopRegistrationDto, body);
  return (await validate(dto, { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property);
}

describe('CreateCopRegistrationDto', () => {
  it('accepts a complete CA registration and normalises mobile and email', async () => {
    const dto = plainToInstance(CreateCopRegistrationDto, valid());
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.mobile).toBe('9876543210');
    expect(dto.email).toBe('asha@example.com');
  });

  it('requires the "Other" text (2 to 100 characters) only when the qualification is Other', async () => {
    const other = { ...valid(), qualification: 'Other', icaiMembershipNo: undefined };
    expect(await errorsFor(other)).toEqual(['qualificationOther']);
    expect(await errorsFor({ ...other, qualificationOther: ' ' })).toEqual(['qualificationOther']);
    expect(await errorsFor({ ...other, qualificationOther: 'Tax advisor' })).toEqual([]);
    // A leftover value is ignored for any other qualification.
    expect(await errorsFor({ ...valid(), qualificationOther: 'x' })).toEqual([]);
  });

  it('requires both OTP verification tokens', async () => {
    expect(await errorsFor({ ...valid(), mobileVerificationToken: undefined })).toEqual(['mobileVerificationToken']);
    expect(await errorsFor({ ...valid(), emailVerificationToken: 'not-a-token' })).toEqual(['emailVerificationToken']);
  });

  it('requires a 6-digit ICAI number only for a Chartered Accountant', async () => {
    expect(await errorsFor({ ...valid(), icaiMembershipNo: undefined })).toEqual(['icaiMembershipNo']);
    expect(await errorsFor({ ...valid(), icaiMembershipNo: '12345' })).toEqual(['icaiMembershipNo']);
    expect(await errorsFor({ ...valid(), qualification: 'Consultant', icaiMembershipNo: undefined })).toEqual([]);
  });

  it('enforces the length limits on the free-text fields', async () => {
    expect(await errorsFor({ ...valid(), name: 'Al' })).toEqual(['name']);
    expect(await errorsFor({ ...valid(), name: 'A'.repeat(101) })).toEqual(['name']);
    expect(await errorsFor({ ...valid(), firm: 'f'.repeat(201) })).toEqual(['firm']);
    expect(await errorsFor({ ...valid(), city: 'P' })).toEqual(['city']);
    expect(await errorsFor({ ...valid(), ulbsWorkedWith: 'u'.repeat(501) })).toEqual(['ulbsWorkedWith']);
    expect(await errorsFor({ ...valid(), workDescription: 'too short' })).toEqual(['workDescription']);
    expect(await errorsFor({ ...valid(), workDescription: 'w'.repeat(2001) })).toEqual(['workDescription']);
  });

  it('trims before checking lengths, so spaces alone do not count', async () => {
    expect(await errorsFor({ ...valid(), ulbsWorkedWith: '      ' })).toEqual(['ulbsWorkedWith']);
  });

  it('rejects a name with digits or symbols', async () => {
    expect(await errorsFor({ ...valid(), name: 'Asha R4o' })).toEqual(['name']);
  });

  it('requires at least one known area of expertise', async () => {
    expect(await errorsFor({ ...valid(), expertise: [] })).toEqual(['expertise']);
    expect(await errorsFor({ ...valid(), expertise: ['Cooking'] })).toEqual(['expertise']);
  });

  it('accepts 0 to 60 whole years of experience', async () => {
    expect(await errorsFor({ ...valid(), yearsOfExperience: 0 })).toEqual([]);
    expect(await errorsFor({ ...valid(), yearsOfExperience: 61 })).toEqual(['yearsOfExperience']);
    expect(await errorsFor({ ...valid(), yearsOfExperience: 2.5 })).toEqual(['yearsOfExperience']);
  });

  it('accepts a numeric string but not a blank string or a boolean for years of experience', async () => {
    expect(await errorsFor({ ...valid(), yearsOfExperience: '0' })).toEqual([]);
    expect(await errorsFor({ ...valid(), yearsOfExperience: '60' })).toEqual([]);
    expect(await errorsFor({ ...valid(), yearsOfExperience: '' })).toEqual(['yearsOfExperience']);
    expect(await errorsFor({ ...valid(), yearsOfExperience: '  ' })).toEqual(['yearsOfExperience']);
    expect(await errorsFor({ ...valid(), yearsOfExperience: false })).toEqual(['yearsOfExperience']);
    expect(await errorsFor({ ...valid(), yearsOfExperience: true })).toEqual(['yearsOfExperience']);
  });

  it('requires the consent version the person saw', async () => {
    expect(await errorsFor({ ...valid(), consentVersion: undefined })).toEqual(['consentVersion']);
  });

  it('requires a mobile number that starts with 6 to 9', async () => {
    expect(await errorsFor({ ...valid(), mobile: '5876543210' })).toEqual(['mobile']);
  });

  it('blocks submit without consent', async () => {
    expect(await errorsFor({ ...valid(), consent: false })).toEqual(['consent']);
    expect(await errorsFor({ ...valid(), consent: undefined })).toEqual(['consent']);
  });
});
