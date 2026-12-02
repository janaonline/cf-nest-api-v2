import { Types } from 'mongoose';
import { isDocExemptForState } from './annual-account-doc-exemption.util';

describe('isDocExemptForState', () => {
  const karnataka = new Types.ObjectId();
  const kerala = new Types.ObjectId();

  it('is true for a State on the document list, comparing ObjectIds and strings alike', () => {
    expect(isDocExemptForState({ exemptStateIds: [String(karnataka)] }, karnataka)).toBe(true);
    expect(isDocExemptForState({ exemptStateIds: [String(karnataka)] }, String(karnataka))).toBe(true);
  });

  it('is false for any other State', () => {
    expect(isDocExemptForState({ exemptStateIds: [String(karnataka)] }, kerala)).toBe(false);
  });

  it('is false with no list, an empty list, no field or no State', () => {
    expect(isDocExemptForState({}, karnataka)).toBe(false);
    expect(isDocExemptForState({ exemptStateIds: [] }, karnataka)).toBe(false);
    expect(isDocExemptForState(undefined, karnataka)).toBe(false);
    expect(isDocExemptForState({ exemptStateIds: [String(karnataka)] }, null)).toBe(false);
  });
});
