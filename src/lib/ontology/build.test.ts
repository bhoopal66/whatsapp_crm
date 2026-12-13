import { describe, expect, it } from 'vitest';

import { esc } from './build';

describe('esc', () => {
  it('escapes backslashes before pipes, so a cell cannot be split', () => {
    expect(esc('a\\|b\nc')).toBe('a\\\\\\|b c');
  });
});
