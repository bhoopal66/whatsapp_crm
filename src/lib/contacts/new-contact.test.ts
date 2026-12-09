import { describe, expect, it } from 'vitest';

import { validateContactPhone } from '@/lib/contacts/phone-validation';

import {
  UAE_PHONE_PREFILL,
  contactNameRequired,
  initialContactPhone,
  isOnlyPhonePrefill,
  phoneAfterPaste,
} from './new-contact';

describe('initialContactPhone', () => {
  it('starts a new contact at +971 5, or at the caller’s number', () => {
    expect(UAE_PHONE_PREFILL).toBe('+971 5');
    expect(initialContactPhone(undefined)).toBe('+971 5');
    expect(initialContactPhone(null)).toBe('+971 5');
    expect(initialContactPhone('  ')).toBe('+971 5');
    expect(initialContactPhone('+44 7700 900123')).toBe('+44 7700 900123');
  });

  it('becomes a valid UAE mobile once the rest is typed after it', () => {
    const typed = `${UAE_PHONE_PREFILL}0 123 4567`;
    expect(validateContactPhone(typed)).toEqual({
      ok: true,
      normalized: '971501234567',
    });
  });
});

describe('isOnlyPhonePrefill', () => {
  it('is true while nothing past the prefill is typed', () => {
    for (const v of ['+971 5', '+9715', '+971 ', '+971', '+97', '+', '', '  '])
      expect(isOnlyPhonePrefill(v)).toBe(true);
  });

  it('is false once a number is being typed, or replaced', () => {
    for (const v of ['+971 50', '+971 4', '+44', '971', '0501234567', '+972'])
      expect(isOnlyPhonePrefill(v)).toBe(false);
  });
});

describe('phoneAfterPaste', () => {
  it('replaces the prefill with a whole pasted number', () => {
    expect(phoneAfterPaste('+971 5', '+971 50 123 4567')).toBe(
      '+971 50 123 4567'
    );
    expect(phoneAfterPaste('+971 5', '+44 7700 900123')).toBe(
      '+44 7700 900123'
    );
    expect(phoneAfterPaste('+971 5', '00971501234567')).toBe('00971501234567');
    expect(phoneAfterPaste('+971', ' 971501234567 ')).toBe('971501234567');
  });

  it('gives a locally written UAE mobile its +971', () => {
    expect(phoneAfterPaste('+971 5', '050 123 4567')).toBe('+971501234567');
    expect(phoneAfterPaste('+971 5', '501234567')).toBe('+971501234567');
    // Arabic-Indic digits count as digits.
    expect(phoneAfterPaste('+971 5', '٠٥٠١٢٣٤٥٦٧')).toBe('+971501234567');
    expect(validateContactPhone('+971501234567').ok).toBe(true);
  });

  it('lets the paste happen as usual otherwise', () => {
    // The rest of a number, pasted after the prefill.
    expect(phoneAfterPaste('+971 5', '0 123 4567')).toBeNull();
    // A number is already being typed: the person decides.
    expect(phoneAfterPaste('+971 50', '+971 50 123 4567')).toBeNull();
    expect(phoneAfterPaste('+971 5', '   ')).toBeNull();
  });
});

describe('contactNameRequired', () => {
  it('needs a name for a new contact, and keeps one an edit would clear', () => {
    expect(contactNameRequired(false, null)).toBe(true);
    expect(contactNameRequired(true, 'Mariam')).toBe(true);
    // Saved without a name (an inbound message): stays editable.
    expect(contactNameRequired(true, null)).toBe(false);
    expect(contactNameRequired(true, '  ')).toBe(false);
  });
});
