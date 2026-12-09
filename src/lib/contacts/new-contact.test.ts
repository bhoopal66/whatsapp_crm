import { describe, expect, it } from 'vitest';

import { validateContactPhone } from '@/lib/contacts/phone-validation';

import {
  UAE_PHONE_PREFILL,
  contactFormMissing,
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
    // Arabic-Indic digits read as digits.
    expect(isOnlyPhonePrefill('+٩٧١')).toBe(true);
  });

  it('is false once a number is being typed, or replaced', () => {
    for (const v of ['+971 50', '+971 4', '+44', '971', '0501234567', '+972'])
      expect(isOnlyPhonePrefill(v)).toBe(false);
  });
});

describe('phoneAfterPaste', () => {
  it('replaces the prefix with a whole pasted number', () => {
    expect(phoneAfterPaste('+971 5', '+971 50 123 4567')).toBe(
      '+971 50 123 4567'
    );
    expect(phoneAfterPaste('+971 5', '+44 7700 900123')).toBe(
      '+44 7700 900123'
    );
    expect(phoneAfterPaste('+971 5', '00971501234567')).toBe('00971501234567');
    expect(phoneAfterPaste('+971', ' 971501234567 ')).toBe('971501234567');
  });

  it('gives a UAE number written locally its +971 while the field offers it', () => {
    expect(phoneAfterPaste('+971 5', '050 123 4567')).toBe('+971501234567');
    expect(phoneAfterPaste('+971 5', '501234567')).toBe('+971501234567');
    expect(phoneAfterPaste('+971 5', '04 123 4567')).toBe('+97141234567');
    // Arabic-Indic digits count as digits.
    expect(phoneAfterPaste('+971 5', '٠٥٠١٢٣٤٥٦٧')).toBe('+971501234567');
    // The code was deleted on purpose: no country is assumed.
    expect(phoneAfterPaste('', '0501234567')).toBeNull();
  });

  it('lets a paste that completes the field land as usual', () => {
    // The rest of a mobile after "+971 5".
    expect(phoneAfterPaste('+971 5', '0 123 4567')).toBeNull();
    // The 5 deleted on purpose, for a landline or a service number:
    // the +971 kept is not thrown away.
    expect(phoneAfterPaste('+971 ', '04 123 4567')).toBeNull();
    expect(phoneAfterPaste('+971 ', '600 599995')).toBeNull();
    expect(phoneAfterPaste('+971', '4 123 4567')).toBeNull();
    expect(validateContactPhone('+971 04 123 4567')).toEqual({
      ok: true,
      normalized: '97141234567',
    });
    expect(validateContactPhone('+971 600 599995').ok).toBe(true);
  });

  it('lands where the selection is', () => {
    // All of "+971 5" selected: a whole number replaces it as usual...
    expect(phoneAfterPaste('+971 5', '+44 7700 900123', 0, 6)).toBeNull();
    // ...and a local mobile still gets its +971.
    expect(phoneAfterPaste('+971 5', '0501234567', 0, 6)).toBe('+971501234567');
  });

  it('leaves everything else to the paste and the save', () => {
    // A number is already being typed: the person decides.
    expect(phoneAfterPaste('+971 50', '+971 50 123 4567')).toBeNull();
    expect(phoneAfterPaste('+971 5', '   ')).toBeNull();
    // Part of a number: lands, and the person goes on typing.
    expect(phoneAfterPaste('+971 5', '0 123 45')).toBeNull();
  });
});

describe('contactFormMissing', () => {
  const add = { isEdit: false, savedName: null };
  it('asks a new contact for a name, then for a number past the prefix', () => {
    expect(
      contactFormMissing({ ...add, name: ' ', phone: '+971 50 123 4567' })
    ).toBe('name');
    expect(
      contactFormMissing({ ...add, name: 'Mariam', phone: '+971 5' })
    ).toBe('phone');
    expect(contactFormMissing({ ...add, name: 'Mariam', phone: '+971' })).toBe(
      'phone'
    );
    expect(contactFormMissing({ ...add, name: 'Mariam', phone: '' })).toBe(
      'phone'
    );
    expect(
      contactFormMissing({ ...add, name: 'Mariam', phone: '+971 50 123 4567' })
    ).toBeNull();
  });

  it('keeps an edit to the name the contact had', () => {
    const edit = { isEdit: true, phone: '971501234567' };
    expect(contactFormMissing({ ...edit, savedName: 'Mariam', name: '' })).toBe(
      'name'
    );
    // Saved without a name (an inbound message): stays editable.
    expect(
      contactFormMissing({ ...edit, savedName: null, name: '' })
    ).toBeNull();
    expect(
      contactFormMissing({
        isEdit: true,
        savedName: null,
        name: '',
        phone: ' ',
      })
    ).toBe('phone');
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
