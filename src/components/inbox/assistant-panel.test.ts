// The workspace switch must not sit inside a <label>: a label forwards
// its click to the switch, so one click toggled it twice (on, then
// straight back off) and an owner could never switch the assistant on.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

describe('Assistant panel switch', () => {
  it('is not wrapped in a <label>', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/components/inbox/assistant-panel.tsx'),
      'utf8'
    ).replace(/\/\/[^\n]*/g, '');
    expect(src).not.toMatch(/<label[^>]*>(?:(?!<\/label>)[\s\S])*<Switch/);
    expect(src).toMatch(/<Switch[\s\S]*?aria-labelledby=/);
  });
});
