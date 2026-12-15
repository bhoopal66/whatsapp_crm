import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8');

describe('AI usage card', () => {
  // The route's tally is typed by LogAiUsageArgs['mode'], so a new mode
  // cannot be left out there; the card could, and its tokens then showed
  // in the total alone.
  it('has a tile for every usage mode the route counts', () => {
    const tally = /const byMode: Record<[\s\S]*?> = \{([\s\S]*?)\n {4}\};/.exec(
      read('src/app/api/ai/usage/route.ts')
    );
    expect(tally, 'byMode not found in the route').not.toBeNull();
    const modes = [...tally![1].matchAll(/^ +(\w+): \{/gm)].map((m) => m[1]);
    expect(modes).toContain('auto_reply');
    expect(modes.length).toBeGreaterThanOrEqual(14);

    const card = read('src/components/agents/ai-usage.tsx');
    const tiles = new Set(
      [...card.matchAll(/data\.by_mode\.(\w+)/g)].map((m) => m[1])
    );
    expect([...tiles].sort()).toEqual([...modes].sort());
  });
});
