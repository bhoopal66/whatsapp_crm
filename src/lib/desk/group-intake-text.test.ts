import { describe, expect, it } from 'vitest';

import {
  QUEUE_REASON_TEXT,
  groupReplyText,
  queueReasonText,
  refusalText,
} from './group-intake-text';
import { QUEUE_REASON_KEYS } from './intake-form';

describe('queueReasonText', () => {
  it.each([
    ['NO_KIND', 'the caption does not say what the file is'],
    [
      'NO_CASE',
      'the caption does not name a case, or the new case details are incomplete',
    ],
    ['NO_CONTACT', 'the new case has no customer contact yet'],
    ['NO_FILE', 'a pending document needs a file'],
    ['CASE_NOT_FOUND', 'no open case matches that number or code'],
    ['BANK_MISMATCH', 'that case is at a different bank'],
    [
      'CASE_EXISTS_NAME_MISMATCH',
      'that licence is on file under another company name',
    ],
    ['COMPANY_RESTRICTED', 'this company or customer is with a colleague'],
  ])('%s', (reason, words) => {
    expect(queueReasonText(reason)).toBe(words);
  });

  it('covers every queue reason the desk names', () => {
    expect(Object.keys(QUEUE_REASON_TEXT).sort()).toEqual(
      [...QUEUE_REASON_KEYS].sort()
    );
  });

  it('falls back for a refusal hint or nothing', () => {
    expect(queueReasonText('CASE_OPEN_FAILED')).toBe(
      'it could not be filed automatically'
    );
    expect(queueReasonText(null)).toBe('it could not be filed automatically');
  });
});

describe('refusalText', () => {
  it.each([
    ['NOT_ALLOWED', 'your login cannot upload to the case desk'],
    ['FILE_INVALID', 'the file is not a readable PDF, JPEG or PNG'],
    ['INVALID', 'the caption could not be read'],
    ['BANK_UNKNOWN', 'the bank in the caption is not known'],
    ['CASE_CLOSED', 'that case is closed'],
    ['CASE_NOT_FOUND', 'no open case matches that number or code'],
    ['COMPANY_RESTRICTED', 'this company or customer is with a colleague'],
  ])('%s', (code, words) => {
    expect(refusalText(code)).toBe(words);
  });

  it('falls back for any other code', () => {
    expect(refusalText('SEQ_EXHAUSTED')).toBe(
      'it could not be filed automatically'
    );
    expect(refusalText(null)).toBe('it could not be filed automatically');
  });
});

describe('groupReplyText', () => {
  it('says only one of three generic outcomes', () => {
    expect(groupReplyText({ kind: 'filed' })).toBe('Received - filed.');
    expect(groupReplyText({ kind: 'queued' })).toBe(
      'Received - sent for sorting.'
    );
    expect(groupReplyText({ kind: 'not_filed' })).toBe(
      'Received - could not be filed; our team will check.'
    );
  });
});
