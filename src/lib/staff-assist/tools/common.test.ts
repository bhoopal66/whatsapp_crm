import { describe, expect, it } from 'vitest';

import { cleanText } from './common';

describe('cleanText', () => {
  it('masks before it clips: half a number is not recognised', () => {
    const id = `${'x'.repeat(20)} 784-1990-1234567-1 and more`;
    expect(cleanText(id, 30)).toBe(`${'x'.repeat(20)} [EID] and`);
    expect(cleanText(id, 24)).toBe(`${'x'.repeat(20)} [EI`);
  });

  it('trims, and gives null for nothing', () => {
    expect(cleanText('  hello  ', 3)).toBe('hel');
    expect(cleanText('  ', 3)).toBeNull();
    expect(cleanText(7, 3)).toBeNull();
  });
});
