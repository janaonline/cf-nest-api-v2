import type { FieldConfig } from 'src/module/xvi-fc/common/types/field-config.type';
import {
  ALLOWED_BANK_ACCOUNT_PROOF_MIME_TYPES,
  MAX_BANK_ACCOUNT_PROOF_FILE_SIZE_KB,
  IFSC_REGEX,
  PFMS_AGENCY_NAME_MAX_LENGTH,
  PFMS_CODE_MAX_LENGTH,
} from '../dto/submit-xvi-fc-bank-account.dto';

/** formId for the bank-account (PFMS) formJson document — see the formId registry in
 *  src/master/form-json-config/CLAUDE.md (22 SFC, 23 EULB, 24 Devolution, 25 FC Unspent,
 *  26 Claim Letter, 30/31 Annual Account, 32 SLB, 33 this form). */
export const BANK_ACCOUNT_FORM_ID = 33;

/** The bank-account fields shown in the right-hand column next to the PFMS agency fields (TS-1442). */
export const BANK_ACCOUNT_END_COLUMN_KEYS = ['ifscCode', 'accountNumber', 'confirmAccountNumber'] as const;

/**
 * PFMS agency details (TS-1442), at the top of the form in the left-hand column. The PFMS SOP asks for them; the ULB's
 * Agency Data Administrator sees them on PFMS. Added to existing formjsons by scripts/add-xvifc-pfms-agency-fields.ts.
 */
export const PFMS_AGENCY_FIELDS: FieldConfig[] = [
  {
    key: 'agencyUniqueId',
    label: 'Agency Unique ID',
    formFieldType: 'text',
    required: true,
    column: 'start',
    textTransform: 'upperNoSpaces',
    placeholder: 'As shown on PFMS',
    hintText:
      'PFMS gives this code when it registers your ULB as an agency. Your Agency Data Administrator can see it on PFMS.',
    validations: [
      { name: 'required', validator: null, message: 'Agency Unique ID is required.' },
      { name: 'maxlength', validator: PFMS_CODE_MAX_LENGTH, message: `Maximum ${PFMS_CODE_MAX_LENGTH} characters.` },
      { name: 'api', validator: null, message: '' },
    ],
  },
  {
    key: 'agencyName',
    label: 'Agency Name',
    formFieldType: 'text',
    required: true,
    column: 'start',
    placeholder: 'As shown on PFMS',
    validations: [
      { name: 'required', validator: null, message: 'Agency Name is required.' },
      {
        name: 'maxlength',
        validator: PFMS_AGENCY_NAME_MAX_LENGTH,
        message: `Maximum ${PFMS_AGENCY_NAME_MAX_LENGTH} characters.`,
      },
      { name: 'api', validator: null, message: '' },
    ],
  },
  {
    key: 'slsCode',
    label: 'SLS Code mapped to',
    formFieldType: 'text',
    required: true,
    column: 'start',
    textTransform: 'upperNoSpaces',
    placeholder: 'As shown on PFMS',
    hintText: "Ask your State DMA for this code. It is the State's SLS Code for XVI-FC grants on PFMS.",
    validations: [
      { name: 'required', validator: null, message: 'SLS Code is required.' },
      { name: 'maxlength', validator: PFMS_CODE_MAX_LENGTH, message: `Maximum ${PFMS_CODE_MAX_LENGTH} characters.` },
      { name: 'api', validator: null, message: '' },
    ],
  },
];

/**
 * Field list for the bank-account form, config-driven the same way SLB's `DEFAULT_SLB_FIELDS`
 * is (see `ulb/slb/constants/slb-form.constants.ts`) — seeded into the `formjsons` collection by
 * `scripts/seed-bank-account-form-json.ts`, not consumed directly by any service yet.
 *
 * `ifscCode`'s `lookup.populates` mapping is verified against `BankAccountService.lookupIfsc()`'s
 * real response shape (`{ifscCode, bankDetails: {name, branch, address, city, state, micr}}`),
 * not guessed. `bankDetails.*` fields are `disabled` — autofilled by that lookup. Only when the
 * lookup returns 404 (an IFSC not yet in Razorpay's list) does the ULB form unlock them for typing;
 * the record is then saved with `ifscVerified: false` for the State to check against the proof. `accountNumber`/`confirmAccountNumber`'s named validation entries
 * (`hasSpaces`/`hasAlphabets`/`hasSpecialChars`/`tooShort`/`tooLong`/`matchesField`) are matched
 * against `digitsOnlyValidator`'s/`matchesFieldValidator`'s error keys by the frontend's generic
 * validation-message display — see `DynamicFormService.toFormGroup()`.
 */
export const DEFAULT_BANK_ACCOUNT_FIELDS: FieldConfig[] = [
  ...PFMS_AGENCY_FIELDS,
  {
    key: 'ifscCode',
    label: 'IFSC Code',
    formFieldType: 'text',
    required: true,
    column: 'end',
    placeholder: 'e.g. SBIN0001234',
    validations: [
      { name: 'required', validator: null, message: 'IFSC code is required.' },
      { name: 'pattern', validator: IFSC_REGEX.source, message: 'Enter a valid Indian IFSC code.' },
      { name: 'api', validator: null, message: '' },
    ],
    lookup: {
      endpoint: 'xvi-fc/bank-account/ifsc/:value',
      populates: {
        'bankDetails.name': 'bankDetails.name',
        'bankDetails.branch': 'bankDetails.branch',
        'bankDetails.address': 'bankDetails.address',
        'bankDetails.city': 'bankDetails.city',
        'bankDetails.state': 'bankDetails.state',
        'bankDetails.micr': 'bankDetails.micr',
      },
    },
  },
  {
    key: 'bankDetails.name',
    label: 'Bank Name',
    formFieldType: 'text',
    required: true,
    disabled: true,
    disabledReason: 'Auto-filled from the IFSC code.',
    validations: [{ name: 'required', validator: null, message: 'Bank name is required.' }],
  },
  {
    key: 'bankDetails.branch',
    label: 'Branch',
    formFieldType: 'text',
    required: true,
    disabled: true,
    disabledReason: 'Auto-filled from the IFSC code.',
    validations: [{ name: 'required', validator: null, message: 'Branch is required.' }],
  },
  {
    key: 'bankDetails.address',
    label: 'Branch Address',
    formFieldType: 'text',
    required: true,
    disabled: true,
    disabledReason: 'Auto-filled from the IFSC code.',
    validations: [{ name: 'required', validator: null, message: 'Branch address is required.' }],
  },
  {
    key: 'bankDetails.city',
    label: 'City',
    formFieldType: 'text',
    required: true,
    disabled: true,
    disabledReason: 'Auto-filled from the IFSC code.',
    validations: [{ name: 'required', validator: null, message: 'City is required.' }],
  },
  {
    key: 'bankDetails.state',
    label: 'State',
    formFieldType: 'text',
    required: false,
    disabled: true,
    disabledReason: 'Auto-filled from the IFSC code.',
  },
  {
    key: 'bankDetails.micr',
    label: 'MICR Code',
    formFieldType: 'text',
    required: false,
    disabled: true,
    disabledReason: 'Auto-filled from the IFSC code.',
  },
  {
    key: 'accountNumber',
    label: 'Account Number',
    formFieldType: 'text',
    required: true,
    column: 'end',
    digitsOnly: true,
    validations: [
      { name: 'required', validator: null, message: 'Account number is required.' },
      { name: 'minlength', validator: 9, message: 'Minimum 9 digits required.' },
      { name: 'maxlength', validator: 18, message: 'Maximum 18 digits allowed.' },
      { name: 'hasSpaces', validator: null, message: 'No spaces allowed.' },
      { name: 'hasAlphabets', validator: null, message: 'No alphabets allowed. Digits only (0-9).' },
      { name: 'hasSpecialChars', validator: null, message: 'No special characters allowed. Digits only (0-9).' },
      { name: 'tooShort', validator: null, message: 'Minimum 9 digits required.' },
      { name: 'tooLong', validator: null, message: 'Maximum 18 digits allowed.' },
      { name: 'api', validator: null, message: '' },
    ],
  },
  {
    key: 'confirmAccountNumber',
    label: 'Confirm Account Number',
    formFieldType: 'text',
    required: true,
    column: 'end',
    matchesField: 'accountNumber',
    digitsOnly: true,
    validations: [
      { name: 'required', validator: null, message: 'Please confirm the account number.' },
      { name: 'hasSpaces', validator: null, message: 'No spaces allowed.' },
      { name: 'hasAlphabets', validator: null, message: 'No alphabets allowed. Digits only (0-9).' },
      { name: 'hasSpecialChars', validator: null, message: 'No special characters allowed. Digits only (0-9).' },
      { name: 'tooShort', validator: null, message: 'Minimum 9 digits required.' },
      { name: 'tooLong', validator: null, message: 'Maximum 18 digits allowed.' },
      { name: 'matchesField', validator: null, message: 'Account numbers do not match.' },
      { name: 'api', validator: null, message: '' },
    ],
  },
  {
    key: 'proofFile',
    label: 'Bank Proof Document',
    formFieldType: 'file',
    required: true,
    allowedFileTypes: [...ALLOWED_BANK_ACCOUNT_PROOF_MIME_TYPES],
    maxFileSize: MAX_BANK_ACCOUNT_PROOF_FILE_SIZE_KB,
    labelHint: 'Cancelled cheque or bank passbook first page. PDF, JPG, or PNG.',
    validations: [{ name: 'required', validator: null, message: 'A bank proof document is required.' }],
  },
];
