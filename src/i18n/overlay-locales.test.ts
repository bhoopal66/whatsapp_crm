import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { mergeMessages, OVERLAY_LOCALES } from './merge';

// hi, ar and zh carry ONLY the Assistant panel (request.ts lays them over
// English). The whole-file parity test in messages.test.ts is not for them:
// this one holds them to their own, smaller contract.
const OVERLAYS = OVERLAY_LOCALES;
const load = (l: string) =>
  JSON.parse(
    readFileSync(join(process.cwd(), 'messages', `${l}.json`), 'utf8')
  );
const en = load('en');

function leaves(node: unknown, path = ''): string[] {
  if (node && typeof node === 'object' && !Array.isArray(node))
    return Object.entries(node).flatMap(([k, v]) =>
      leaves(v, path ? `${path}.${k}` : k)
    );
  return [path];
}

describe.each(OVERLAYS)('%s.json (Assistant panel only)', (locale) => {
  const own = load(locale);
  it('holds only the Assistant namespace and the command bar row', () => {
    expect(Object.keys(own).sort()).toEqual(['Assistant', 'CommandBar']);
    expect(leaves(own.CommandBar)).toEqual(['actions.assistant']);
  });
  it('translates every Assistant key, and no key English lacks', () => {
    expect(leaves(own.Assistant).sort()).toEqual(leaves(en.Assistant).sort());
  });
  it('has no empty string and keeps the placeholders English has', () => {
    for (const k of leaves(own.Assistant)) {
      const get = (o: Record<string, unknown>) =>
        k
          .split('.')
          .reduce<unknown>((a, p) => (a as Record<string, unknown>)[p], o);
      const v = String(get(own.Assistant));
      expect(v.trim(), k).not.toBe('');
      const ph = (s: string) => (s.match(/\{[^}]+\}/g) ?? []).sort();
      expect(ph(v), k).toEqual(ph(String(get(en.Assistant))));
    }
  });
  it('leaves every other namespace English after the merge', () => {
    const merged = mergeMessages(en, own) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(merged.Sidebar).toEqual(en.Sidebar);
    expect(merged.Assistant.title).toBe(own.Assistant.title);
    expect(merged.CommandBar.actions.newBroadcast).toBe(
      en.CommandBar.actions.newBroadcast
    );
  });
});
