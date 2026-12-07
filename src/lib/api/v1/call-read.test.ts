import { describe, expect, it } from 'vitest';

import type { SupabaseClient } from '@supabase/supabase-js';

import { transcriptStatus } from './call-read';

type Row = Record<string, unknown> | null;

/** A `call_transcripts` table that records every select list asked of it. */
function fakeDb(state: Row, hasBody: boolean) {
  const selects: string[] = [];
  const chain = (cols: string) => {
    const q = {
      eq: () => q,
      not: () => q,
      neq: () => q,
      maybeSingle: async () => ({
        data: cols === 'call_id' ? (hasBody ? { call_id: 'c1' } : null) : state,
        error: null,
      }),
    };
    return q;
  };
  const db = {
    from: () => ({
      select: (cols: string) => {
        selects.push(cols);
        return chain(cols);
      },
    }),
  } as unknown as SupabaseClient;
  return { db, selects };
}

const status = (state: Row, hasBody = false) => {
  const f = fakeDb(state, hasBody);
  return transcriptStatus(f.db, 'a1', 'c1').then((s) => ({ s, ...f }));
};

describe('transcriptStatus (GET /api/v1/calls/{id})', () => {
  it('never puts the text in a select list', async () => {
    const done = { status: 'done', language: 'en', error: null };
    for (const hasBody of [true, false]) {
      const { selects } = await status(done, hasBody);
      expect(selects.length).toBeGreaterThan(0);
      for (const cols of selects)
        expect(cols.split(',').map((c) => c.trim())).not.toContain('body');
    }
  });

  it('answers the state a client may know', async () => {
    const row = (s: string, error: string | null = null) => ({
      status: s,
      language: null,
      error,
    });
    expect((await status(null)).s).toBe('none');
    expect((await status(row('working'))).s).toBe('working');
    expect((await status(row('failed', 'provider'))).s).toBe('failed');
    expect((await status(row('failed', 'unplayable'))).s).toBe('none');
    expect((await status(row('done'), true)).s).toBe('done');
    expect((await status(row('done'), false)).s).toBe('none');
  });
});
