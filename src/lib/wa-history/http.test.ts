import { describe, expect, it } from 'vitest';

import { ilikeValue } from './http';

describe('ilikeValue', () => {
  it('wraps the search in % and quotes it', () => {
    expect(ilikeValue('hello')).toBe('"%hello%"');
  });

  it('escapes the LIKE wildcards, and * which PostgREST reads as %', () => {
    // Each wildcard gets a LIKE backslash, which the quoting doubles.
    expect(ilikeValue('50%')).toBe('"%50\\\\%%"');
    expect(ilikeValue('a_b')).toBe('"%a\\\\_b%"');
    expect(ilikeValue('a*b')).toBe('"%a\\\\*b%"');
    expect(ilikeValue('**')).toBe('"%\\\\*\\\\*%"');
  });

  it('escapes the quoting so a comma or parenthesis cannot change the filter', () => {
    expect(ilikeValue('a"),or(b')).toBe('"%a\\"),or(b%"');
    expect(ilikeValue('a\\b')).toBe('"%a\\\\\\\\b%"');
  });
});
