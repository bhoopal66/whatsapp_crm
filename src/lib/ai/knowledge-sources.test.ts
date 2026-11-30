import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  KNOWLEDGE_SOURCES_MAX,
  knowledgeSources,
  sourcesFromRows,
} from './knowledge-sources';

const row = (id: string, doc: string, title: unknown) => ({
  id,
  document_id: doc,
  ai_knowledge_documents: { title },
});

describe('sourcesFromRows', () => {
  it('names each document once, in the order of the best passage', () => {
    const passages = [{ id: 'c3' }, { id: 'c1' }, { id: 'c2' }, { id: 'c9' }];
    const rows = [
      row('c1', 'd1', 'Pricing FAQ'),
      row('c2', 'd1', 'Pricing FAQ'),
      row('c3', 'd2', ' ADCB checklist '),
    ];
    expect(sourcesFromRows(passages, rows)).toEqual([
      { documentId: 'd2', title: 'ADCB checklist' },
      { documentId: 'd1', title: 'Pricing FAQ' },
    ]);
  });

  it('caps the list, skips blank titles, and takes an embedded array', () => {
    const passages = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
    const rows = [
      { id: 'a', document_id: 'da', ai_knowledge_documents: [{ title: 'A' }] },
      row('b', 'db', ''),
      row('c', 'dc', 'C'),
      row('d', 'dd', 'D'),
      row('e', 'de', 'E'),
    ];
    const out = sourcesFromRows(passages, rows);
    expect(out.map((s) => s.title)).toEqual(['A', 'C', 'D']);
    expect(out).toHaveLength(KNOWLEDGE_SOURCES_MAX);
  });
});

describe('knowledgeSources', () => {
  function db(result: { data: unknown; error: unknown }) {
    const calls: unknown[][] = [];
    const q: Record<string, unknown> = {};
    q.select = (...a: unknown[]) => (calls.push(['select', ...a]), q);
    q.eq = (...a: unknown[]) => (calls.push(['eq', ...a]), q);
    q.in = async (...a: unknown[]) => (calls.push(['in', ...a]), result);
    return { client: { from: () => q } as unknown as SupabaseClient, calls };
  }

  it('reads on the caller client, scoped to the account', async () => {
    const { client, calls } = db({
      data: [row('c1', 'd1', 'Doc')],
      error: null,
    });
    expect(await knowledgeSources(client, 'acc', [{ id: 'c1' }])).toEqual([
      { documentId: 'd1', title: 'Doc' },
    ]);
    expect(calls).toContainEqual(['eq', 'account_id', 'acc']);
    expect(calls).toContainEqual(['in', 'id', ['c1']]);
  });

  it('answers none on a failure or with nothing retrieved', async () => {
    expect(
      await knowledgeSources(
        db({ data: null, error: { message: 'x' } }).client,
        'acc',
        [{ id: 'c1' }]
      )
    ).toEqual([]);
    const from = vi.fn();
    expect(
      await knowledgeSources({ from } as unknown as SupabaseClient, 'acc', [])
    ).toEqual([]);
    expect(from).not.toHaveBeenCalled();
  });
});
