import { describe, expect, it } from 'vitest';

import { parseBody, parseInline, previewSegments } from '../format';

// Every reader's browser parses what anyone in the channel wrote: no
// text of the size a message may have takes more than a moment.
const MAX = 8000;
const fill = (piece: string) =>
  piece.repeat(Math.ceil(MAX / piece.length)).slice(0, MAX);

const PUMPS = [
  ' `a',
  '`a ',
  ' *a',
  ' _a',
  ' ~a',
  '*_~',
  '*a* `b` ',
  ' *a `b`',
  '``a`',
  '```a\n',
  '```\n',
  '> `a\n',
  '- *a\n',
  '1. _a\n',
  '(https://a.b/',
  'https://a.b/)))) ',
  '@channel ',
  '<@00000000-0000-4000-8000-000000000001> ',
  '*`a`* _`b`_ ',
];

describe('chat formatting is one pass', () => {
  it.each(PUMPS)('%j', (piece) => {
    const body = fill(piece);
    const started = performance.now();
    for (let i = 0; i < 5; i += 1) {
      parseBody(body, []);
      previewSegments(body, []);
    }
    expect((performance.now() - started) / 5).toBeLessThan(60);
  });

  it('never nests deeper than its three markers', () => {
    const deep = `${'*_~'.repeat(100)}a${'~_*'.repeat(100)}`;
    let depth = 0;
    const walk = (nodes: ReturnType<typeof parseInline>, d: number) => {
      depth = Math.max(depth, d);
      for (const n of nodes) if ('children' in n) walk(n.children, d + 1);
    };
    walk(parseInline(deep, []), 0);
    expect(depth).toBeLessThanOrEqual(3);
    depth = 0;
    walk(parseInline('*_~a~_*', []), 0);
    expect(depth).toBe(3);
  });

  it('a closer is still found across other runs and unmatched openers', () => {
    expect(parseInline('a ``b`c`` d `e`', [])).toEqual([
      { type: 'text', text: 'a ' },
      { type: 'code', text: 'b`c' },
      { type: 'text', text: ' d ' },
      { type: 'code', text: 'e' },
    ]);
    expect(parseInline(' `a `b` *c _d*', [])).toEqual([
      { type: 'text', text: ' ' },
      { type: 'code', text: 'a `b' },
      { type: 'text', text: ' ' },
      { type: 'bold', children: [{ type: 'text', text: 'c _d' }] },
    ]);
  });
});
