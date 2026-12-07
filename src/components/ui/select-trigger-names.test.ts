import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// A `<SelectTrigger>` renders `<button role="combobox">`, and a combobox
// does not take its name from its content: with no aria-label,
// aria-labelledby or `<label for>` a screen reader announces it as just
// "combobox" (axe `button-name`, critical).
//
// This scan fails when a `<SelectTrigger` opening tag has none of
// `aria-label=`, `aria-labelledby=`, or `id=` paired with a `htmlFor=` that
// carries the same id text somewhere in the same file. A `{...spread}` does
// not exempt a tag.

const SRC = join(process.cwd(), 'src');

/** file (relative to the repo root) -> why its triggers are named elsewhere. */
const ALLOWED: Record<string, string> = {};

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (full.endsWith('.tsx') && !full.endsWith('.test.tsx'))
      out.push(full);
  }
}

/** The attribute text of the `<SelectTrigger` tag starting at `start`. */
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

const TRIGGER_OPEN = /<SelectTrigger(?![A-Za-z])/g;

function isNamed(tag: string, source: string): boolean {
  if (/\saria-label=/.test(tag) || /\saria-labelledby=/.test(tag)) return true;
  const id = /\sid=("[^"]*"|\{[^}]*\})/.exec(tag);
  if (!id) return false;
  const text = id[1].replace(/^["{]|["}]$/g, '');
  return (
    source.includes(`htmlFor="${text}"`) || source.includes(`htmlFor={${text}}`)
  );
}

function offenders(file: string, source: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(TRIGGER_OPEN)) {
    if (isNamed(openingTag(source, m.index), source)) continue;
    const line = source.slice(0, m.index).split('\n').length;
    found.push(`${file}:${line}`);
  }
  return found;
}

describe('SelectTrigger names', () => {
  it('every <SelectTrigger> has an accessible name', () => {
    const files: string[] = [];
    walk(SRC, files);
    const bad: string[] = [];
    for (const full of files) {
      const rel = relative(process.cwd(), full).split('\\').join('/');
      if (rel.startsWith('src/components/ui/') || ALLOWED[rel]) continue;
      bad.push(...offenders(rel, readFileSync(full, 'utf8')));
    }
    expect(
      bad,
      `A <SelectTrigger> with no aria-label, aria-labelledby or matching <label htmlFor> is announced as just "combobox". Name it:\n${bad.join('\n')}`
    ).toEqual([]);
  });
});
