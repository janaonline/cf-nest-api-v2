import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Types } from 'mongoose';
import { RegisterCopDto } from './register-cop.dto';

const valid = {
  name: 'Asha Rao',
  qualification: 'Chartered Accountant',
  icaiMembershipNo: '012345',
  stateId: new Types.ObjectId().toString(),
  city: 'Pune',
  expertise: ['Municipal Accounts'],
  yearsOfExperience: 12,
  ulbYearsOfExperience: 4,
  mobile: '9876543210',
  email: 'Asha@Example.com ',
  displayConsent: true,
  storeConsent: true,
  consentVersion: '2026-12-24',
  mobileVerificationToken: 'a'.repeat(48),
  emailVerificationToken: 'b'.repeat(48),
};

const errorsOf = async (over: Record<string, unknown>) => {
  const dto = plainToInstance(RegisterCopDto, { ...valid, ...over });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  return errors.map((e) => e.property);
};

describe('RegisterCopDto', () => {
  it('accepts a valid form and lower-cases the email', async () => {
    const dto = plainToInstance(RegisterCopDto, valid);
    expect(await validate(dto)).toEqual([]);
    expect(dto.email).toBe('asha@example.com');
  });

  it('accepts 0 years of experience', async () => {
    expect(await errorsOf({ yearsOfExperience: 0, ulbYearsOfExperience: 0 })).toEqual([]);
    expect(await errorsOf({ yearsOfExperience: '0', ulbYearsOfExperience: '0' })).toEqual([]);
  });

  it.each([[''], [true], [2.5], [-1], [61], ['abc']])('refuses %p years', async (years) => {
    expect(await errorsOf({ yearsOfExperience: years })).toEqual(['yearsOfExperience']);
  });

  it('needs the ICAI number only from a Chartered Accountant', async () => {
    expect(await errorsOf({ icaiMembershipNo: '12' })).toEqual(['icaiMembershipNo']);
    expect(await errorsOf({ qualification: 'Cost Accountant', icaiMembershipNo: undefined })).toEqual([]);
  });

  it('needs qualification and institution for the education follow-up', async () => {
    expect(await errorsOf({ qualification: 'Public Finance Consultant' })).toEqual([
      'qualificationDetail',
      'institution',
    ]);
    expect(
      await errorsOf({
        qualification: 'Public Finance Consultant',
        qualificationDetail: 'MBA',
        institution: 'IIM Bangalore',
      }),
    ).toEqual([]);
  });

  it('needs only the designation from a Retired Government Officer, and nothing from Other', async () => {
    expect(await errorsOf({ qualification: 'Retired Government Officer' })).toEqual(['qualificationDetail']);
    expect(
      await errorsOf({ qualification: 'Retired Government Officer', qualificationDetail: 'Joint Secretary' }),
    ).toEqual([]);
    expect(await errorsOf({ qualification: 'Other' })).toEqual([]);
  });

  it('needs the other area when Other is ticked', async () => {
    expect(await errorsOf({ expertise: ['Other'] })).toEqual(['expertiseOther']);
    expect(await errorsOf({ expertise: ['Other'], expertiseOther: 'Tax' })).toEqual([]);
    expect(await errorsOf({ expertise: [] })).toEqual(['expertise']);
  });

  it('needs both consents, each ticked', async () => {
    expect(await errorsOf({ displayConsent: false, storeConsent: undefined })).toEqual([
      'displayConsent',
      'storeConsent',
    ]);
  });

  it('refuses fields the form does not have (old TS-1457 answers)', async () => {
    expect(await errorsOf({ workDescription: 'x' })).toEqual(['workDescription']);
  });
});
