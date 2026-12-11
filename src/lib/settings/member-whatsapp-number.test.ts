import { describe, expect, it } from 'vitest';
import {
  memberWhatsappDisplay,
  memberWhatsappRequestPhone,
} from './member-whatsapp-number';

describe('memberWhatsappRequestPhone', () => {
  it('a blank or whitespace draft removes the number', () => {
    expect(memberWhatsappRequestPhone('')).toEqual({ ok: true, phone: null });
    expect(memberWhatsappRequestPhone('   ')).toEqual({
      ok: true,
      phone: null,
    });
  });

  it('a typed international number is sent as digits', () => {
    expect(memberWhatsappRequestPhone('+971 50 123 4567')).toEqual({
      ok: true,
      phone: '971501234567',
    });
    expect(memberWhatsappRequestPhone('971501234567')).toEqual({
      ok: true,
      phone: '971501234567',
    });
  });

  it('something that is not a number is refused before a request', () => {
    expect(memberWhatsappRequestPhone('abc')).toEqual({ ok: false });
  });
});

describe('memberWhatsappDisplay', () => {
  it('shows saved digits in the international format people read', () => {
    expect(memberWhatsappDisplay('971501234567')).toBe('+971 50 123 4567');
  });

  it('shows nothing when no number is saved', () => {
    expect(memberWhatsappDisplay(null)).toBe('');
    expect(memberWhatsappDisplay(undefined)).toBe('');
    expect(memberWhatsappDisplay('')).toBe('');
  });
});
