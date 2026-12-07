import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// base-ui's Select shows the selected option's VALUE in a bare
// `<SelectValue />` until the list has been opened once, unless the
// `<Select>` was given an `items` prop ({ value, label } pairs). A picker
// whose values are ids or sentinels therefore showed `__none__`, `__all__`
// or a UUID in its closed trigger.
//
// This scan fails when a self-closing `<SelectValue />` sits inside a
// `<Select ...>` whose opening tag has no `items=`. A `<SelectValue>` with
// children computes its own label and is not matched.

const SRC = join(process.cwd(), 'src');

/** file (relative to the repo root) -> why its values are their own labels. */
const ALLOWED: Record<string, string> = {
  'src/components/ui/time-picker.tsx':
    'hour and minute pickers: the value ("09", "30") is the visible label',
};

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.tsx')) out.push(full);
  }
}

/** The attribute text of the `<Select` tag starting at `start`. */
function openingTag(source: string, start: number): string {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '>' && depth === 0) return source.slice(start, i + 1);
  }
  return source.slice(start);
}

const SELECT_OPEN = /<Select(?![A-Za-z])/g;

function offenders(file: string, source: string): string[] {
  const found: string[] = [];
  const opens: number[] = [];
  for (const m of source.matchAll(SELECT_OPEN)) opens.push(m.index);
  for (const m of source.matchAll(/<SelectValue\s*\/>/g)) {
    const before = opens.filter((o) => o < m.index);
    const start = before[before.length - 1];
    if (start === undefined) continue;
    if (/\sitems=/.test(openingTag(source, start))) continue;
    const line = source.slice(0, m.index).split('\n').length;
    found.push(`${file}:${line}`);
  }
  return found;
}

describe('SelectValue shows labels', () => {
  it('every bare <SelectValue /> sits in a <Select> that has items', () => {
    const files: string[] = [];
    walk(SRC, files);
    const bad: string[] = [];
    for (const full of files) {
      const rel = relative(process.cwd(), full).split('\\').join('/');
      if (ALLOWED[rel]) continue;
      bad.push(...offenders(rel, readFileSync(full, 'utf8')));
    }
    expect(
      bad,
      `A bare <SelectValue /> without <Select items={...}> shows the raw value in the closed trigger. Pass items built from the SelectItem options, or allow-list the file when value and label are the same string:\n${bad.join('\n')}`
    ).toEqual([]);
  });
});
