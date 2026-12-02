import { describe, expect, it } from 'vitest';

import { logText } from './log-text';

describe('logText', () => {
  it('keeps a forged line on the same line, visibly', () => {
    expect(logText('timeout\n[auth] admin signed in')).toBe(
      'timeout\u2424[auth] admin signed in'
    );
    expect(logText('a\r\nb\u2028c\u0000')).toBe(
      'a\u2424\u2424b\\u2028c\\u0000'
    );
  });

  it('reads an Error by its message and anything else as text', () => {
    expect(logText(new Error('boom\nx'))).toBe('boom\u2424x');
    expect(logText(42)).toBe('42');
    expect(logText(null)).toBe('null');
  });

  it('caps a long value', () => {
    expect(logText('x'.repeat(600))).toBe(`${'x'.repeat(500)}…`);
    expect(logText('abcdef', 3)).toBe('abc…');
  });

  it('leaves ordinary text, Arabic included, alone', () => {
    expect(logText('رفض البوابة: 404 not found')).toBe(
      'رفض البوابة: 404 not found'
    );
  });
});
