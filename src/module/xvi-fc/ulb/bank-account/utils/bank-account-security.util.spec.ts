import { FORM_STATUS } from 'src/common/constants/form-status.constants';
import {
  buildSafeBankAccountResponse,
  decryptAccountNumber,
  encryptAccountNumber,
  getAccountNumberLast4,
  hashAccountNumber,
  maskAccountNumber,
} from './bank-account-security.util';

describe('bank-account-security.util', () => {
  const originalEncryptionKey = process.env.BANK_ACCOUNT_ENCRYPTION_KEY;
  const originalHashSecret = process.env.BANK_ACCOUNT_HASH_SECRET;

  beforeEach(() => {
    process.env.BANK_ACCOUNT_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    process.env.BANK_ACCOUNT_HASH_SECRET = 'test-bank-account-hash-secret';
  });

  afterAll(() => {
    if (originalEncryptionKey === undefined) {
      delete process.env.BANK_ACCOUNT_ENCRYPTION_KEY;
    } else {
      process.env.BANK_ACCOUNT_ENCRYPTION_KEY = originalEncryptionKey;
    }

    if (originalHashSecret === undefined) {
      delete process.env.BANK_ACCOUNT_HASH_SECRET;
    } else {
      process.env.BANK_ACCOUNT_HASH_SECRET = originalHashSecret;
    }
  });

  it('masks all but the last four account-number digits', () => {
    expect(maskAccountNumber('123456789012')).toBe('********9012');
  });

  it('returns the last four account-number digits', () => {
    expect(getAccountNumberLast4('123456789012')).toBe('9012');
  });

  it('hashes account numbers deterministically', () => {
    const firstHash = hashAccountNumber('123456789012');
    const secondHash = hashAccountNumber('123456789012');

    expect(firstHash).toBe(secondHash);
    expect(firstHash).not.toBe('123456789012');
  });

  it('encrypts and decrypts account numbers', () => {
    const accountNumber = '123456789012';
    const encryptedValue = encryptAccountNumber(accountNumber);

    expect(encryptedValue).not.toBe(accountNumber);
    expect(decryptAccountNumber(encryptedValue)).toBe(accountNumber);
  });

  it('maps records to safe responses without encrypted, hash, or full account-number fields', () => {
    const response = buildSafeBankAccountResponse(
      {
        _id: 'record-id',
        ulb: 'ulb-id',
        designYear: 'year-id',
        ifscCode: 'SBIN0123456',
        bankDetails: { name: 'State Bank of India' },
        accountNumber: '123456789012',
        accountNumberEncrypted: 'encrypted-value',
        accountNumberHash: 'hash-value',
        accountNumberMasked: '********9012',
        accountNumberLast4: '9012',
        proofFile: {
          originalName: 'proof.pdf',
          mimeType: 'application/pdf',
          pages: 2,
          sizeKb: 1,
          s3Key: 'xvi-fc/bank-account/66/67/proof/proof.pdf',
          sha256: 'a'.repeat(64),
        },
        currentFormStatus: FORM_STATUS.IN_PROGRESS,
        submittedBy: 'user-id',
        submittedAt: new Date('2026-01-01T00:00:00.000Z'),
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      (s3Key) => `https://signed.example.com/${s3Key}`,
    );

    expect(response).toMatchObject({
      accountNumberMasked: '********9012',
      accountNumberLast4: '9012',
      currentFormStatus: FORM_STATUS.IN_PROGRESS,
      currentFormStatusLabel: 'In Progress',
      proofFile: {
        originalName: 'proof.pdf',
        mimeType: 'application/pdf',
        pages: 2,
        sizeKb: 1,
        s3Key: 'xvi-fc/bank-account/66/67/proof/proof.pdf',
        sha256: 'a'.repeat(64),
        fileUrl: 'https://signed.example.com/xvi-fc/bank-account/66/67/proof/proof.pdf',
      },
    });
    expect(response).not.toHaveProperty('accountNumber');
    expect(response).not.toHaveProperty('accountNumberEncrypted');
    expect(response).not.toHaveProperty('accountNumberHash');
    expect(response).not.toHaveProperty('proof');
  });

  it("drops the reviewers' IP address and browser from the decisions", () => {
    const decidedBy = { userId: 'u', role: 'STATE', name: 'S', ipAddress: '10.0.0.1', userAgent: 'Firefox' };
    const decision = { status: 'APPROVED', note: null, decidedAt: new Date('2026-01-02T00:00:00.000Z'), decidedBy };
    const response = buildSafeBankAccountResponse(
      {
        _id: 'record-id',
        currentFormStatus: FORM_STATUS.APPROVED_BY_STATE,
        stateDecision: decision,
        mohuaDecision: decision,
      },
      (s3Key) => s3Key,
    );

    expect(JSON.stringify(response)).not.toMatch(/ipAddress|userAgent/);
    expect(response.stateDecision?.decidedBy).toMatchObject({ name: 'S', role: 'STATE' });
  });
});
