import { describe, expect, it } from 'vitest';

import { logText } from './log-text';

describe('logText', () => {
  it('keeps a forged line on the same line, visibly', () => {
    expect(logText('timeout\n[auth] admin signed in')).toBe(
      'timeout\\n[auth] admin signed in'
    );
    expect(logText('a\r\nb\u2028c\u0000')).toBe('a\\r\\nb\\u2028c\\u0000');
    expect(logText('a\nb')).not.toContain('\n');
  });

  it('reads an Error by its message and anything else as text', () => {
    expect(logText(new Error('boom\nx'))).toBe('boom\\nx');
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
