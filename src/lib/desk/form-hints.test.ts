import { describe, expect, it } from 'vitest';

import {
  newCaseMissing,
  rejectBlock,
  sortFileBlock,
  trayDismissBlock,
  trayFileBlock,
} from './form-hints';

describe('sortFileBlock', () => {
  it('needs a kind, a found case, then the typed confirmation on a mismatch', () => {
    const k = { kindChosen: true };
    expect(
      sortFileBlock({
        kindChosen: false,
        found: true,
        mismatch: false,
        confirmed: false,
      })
    ).toBe('noKind');
    expect(
      sortFileBlock({ ...k, found: false, mismatch: false, confirmed: false })
    ).toBe('noCase');
    expect(
      sortFileBlock({ ...k, found: true, mismatch: true, confirmed: false })
    ).toBe('confirm');
    expect(
      sortFileBlock({ ...k, found: true, mismatch: true, confirmed: true })
    ).toBeNull();
    expect(
      sortFileBlock({ ...k, found: true, mismatch: false, confirmed: false })
    ).toBeNull();
  });
});

describe('newCaseMissing', () => {
  it('lists every missing field in form order', () => {
    expect(
      newCaseMissing({
        legalName: ' ',
        licence: '',
        bankCode: '',
        product: '',
        hasContact: false,
      })
    ).toEqual(['company', 'licence', 'bank', 'product', 'contact']);
  });
  it('is empty when complete', () => {
    expect(
      newCaseMissing({
        legalName: 'Kite',
        licence: '123',
        bankCode: 'RAK',
        product: 'Loan',
        hasContact: true,
      })
    ).toEqual([]);
  });
});

describe('reasons', () => {
  it('rejects blank reasons', () => {
    expect(rejectBlock('  ')).toBe('reason');
    expect(rejectBlock('duplicate')).toBeNull();
  });
  it('tray filing needs a pick and, when asked, a typed name', () => {
    expect(
      trayFileBlock({ picked: false, mustConfirm: false, confirm: '' })
    ).toBe('pick');
    expect(
      trayFileBlock({ picked: true, mustConfirm: true, confirm: ' ' })
    ).toBe('confirm');
    expect(
      trayFileBlock({ picked: true, mustConfirm: true, confirm: 'Kite' })
    ).toBeNull();
    expect(
      trayFileBlock({ picked: true, mustConfirm: false, confirm: '' })
    ).toBeNull();
  });
  it('tray dismissing needs three characters', () => {
    expect(trayDismissBlock('ab')).toBe('reason');
    expect(trayDismissBlock('  a ')).toBe('reason');
    expect(trayDismissBlock('dup')).toBeNull();
  });
});
