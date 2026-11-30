import { describe, expect, it } from 'vitest';

import {
  arabiziSearchTerms,
  expandArabiziQuery,
  looksArabizi,
} from './arabizi';

describe('looksArabizi', () => {
  it.each([
    'abi afta7 7sab tejari',
    'shlonak, wayed zain',
    'mar7aba, kam el rusoom?',
    'ana abgha gar6 shakhsi',
    'salam alaikum, ba3d ma wsal el kashf',
    'inshallah bukra',
    'momken ta2kid',
  ])('reads %s as Arabizi', (text) => {
    expect(looksArabizi(text)).toBe(true);
  });

  it.each([
    'Hi, I want to open a business account',
    'Please call me at 7pm on the 2nd',
    'Send it to 0501234567, ref AB1234',
    'My 4g is slow and I use 2fa',
    'Thanks!',
    'مرحبا، أريد فتح حساب',
    '',
    'a',
  ])('does not read %s as Arabizi', (text) => {
    expect(looksArabizi(text)).toBe(false);
  });
});

describe('the knowledge-base query', () => {
  it('adds English and Arabic words for the banking terms used', () => {
    expect(arabiziSearchTerms('abi afta7 7sab tejari w kam el rusoom')).toEqual(
      ['account حساب', 'business تجاري', 'fees رسوم']
    );
    expect(arabiziSearchTerms('ana abgha gar6 3ala el ratib')).toEqual([
      'loan قرض',
      'salary راتب',
    ]);
    expect(expandArabiziQuery('abi afta7 7sab')).toBe(
      'abi afta7 7sab\naccount حساب'
    );
  });

  it('leaves English and Arabic-script queries as they are', () => {
    expect(expandArabiziQuery('fee schedule for the account')).toBe(
      'fee schedule for the account'
    );
    expect(expandArabiziQuery('أريد فتح حساب')).toBe('أريد فتح حساب');
    // Arabizi with no banking term: nothing to add.
    expect(expandArabiziQuery('shlonak, wayed zain')).toBe(
      'shlonak, wayed zain'
    );
  });
});
