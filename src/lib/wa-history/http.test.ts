import { describe, expect, it } from 'vitest';

import { ilikeValue } from './http';

describe('ilikeValue', () => {
  it('wraps the search in % and quotes it', () => {
    expect(ilikeValue('hello')).toBe('"%hello%"');
  });

  it('escapes a typed % and _ with a LIKE backslash, which the quoting doubles', () => {
    expect(ilikeValue('50%')).toBe('"%50\\\\%%"');
    expect(ilikeValue('a_b')).toBe('"%a\\\\_b%"');
  });

  it('turns * into an unescaped _: PostgREST makes every * a %, so an escaped one would be a literal percent', () => {
    expect(ilikeValue('2*3')).toBe('"%2_3%"');
    expect(ilikeValue('**')).toBe('"%__%"');
    // Mixed with typed wildcards: only the typed ones are escaped.
    expect(ilikeValue('a*_%')).toBe('"%a_\\\\_\\\\%%"');
  });

  it('escapes the quoting so a comma or parenthesis cannot change the filter', () => {
    expect(ilikeValue('a"),or(b')).toBe('"%a\\"),or(b%"');
    expect(ilikeValue('a\\b')).toBe('"%a\\\\\\\\b%"');
    expect(ilikeValue('a,(b)')).toBe('"%a,(b)%"');
  });
});
