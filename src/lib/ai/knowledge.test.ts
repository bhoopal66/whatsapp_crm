import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({
  embedTexts: vi.fn(),
  assertAiTransfer: vi.fn(async () => {}),
}));
vi.mock('./embeddings', async (orig) => ({
  embeddingsCredential: (await orig<typeof import('./embeddings')>())
    .embeddingsCredential,
  embedTexts: h.embedTexts,
  toVectorLiteral: (v: number[]) => `[${v.join(',')}]`,
}));
vi.mock('@/lib/privacy/ai-transfer', () => ({
  assertAiTransfer: h.assertAiTransfer,
}));

import {
  retrieveKnowledge,
  retrieveKnowledgeScored,
  ingestDocument,
} from './knowledge';
import { ingestWarning } from './ingest-warning';

interface FakeState {
  semantic: { id: string; content: string; distance?: number }[];
  fts: { id: string; content: string }[];
  chunkCount: number;
  rpcCalls: string[];
  inserted: Record<string, unknown>[] | null;
  deletedFor: string | null;
}

function makeDb() {
  const state: FakeState = {
    semantic: [],
    fts: [],
    chunkCount: 5, // account has a non-empty KB by default
    rpcCalls: [],
    inserted: null,
    deletedFor: null,
  };
  const db = {
    rpc: (name: string) => {
      state.rpcCalls.push(name);
      if (name === 'match_ai_knowledge_semantic')
        return Promise.resolve({ data: state.semantic, error: null });
      if (name === 'match_ai_knowledge_fts')
        return Promise.resolve({ data: state.fts, error: null });
      return Promise.resolve({ data: null, error: null });
    },
    from: () => ({
      // retrieveKnowledge's empty-KB count guard.
      select: () => ({
        eq: () => Promise.resolve({ count: state.chunkCount, error: null }),
      }),
      delete: () => ({
        eq: (_col: string, val: string) => {
          state.deletedFor = val;
          return Promise.resolve({ error: null });
        },
      }),
      insert: (rows: Record<string, unknown>[]) => {
        state.inserted = rows;
        return Promise.resolve({ error: null });
      },
    }),
  };
  return { db: db as unknown as SupabaseClient, state };
}

beforeEach(() => {
  h.embedTexts.mockReset();
  h.embedTexts.mockImplementation(async (_key: string, inputs: string[]) =>
    inputs.map((_, i) => [i, i])
  );
});

describe('retrieveKnowledge', () => {
  it('returns [] for an empty query without touching the DB', async () => {
    const { db, state } = makeDb();
    expect(
      await retrieveKnowledge(db, 'acct', { embeddingsApiKey: null }, '  ')
    ).toEqual([]);
    expect(state.rpcCalls).toEqual([]);
  });

  it('short-circuits (no embed, no RPC) when the KB is empty', async () => {
    const { db, state } = makeDb();
    state.chunkCount = 0;
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q'
    );
    expect(out).toEqual([]);
    expect(h.embedTexts).not.toHaveBeenCalled();
    expect(state.rpcCalls).toEqual([]);
  });

  it('embeds the question with identifiers masked', async () => {
    const { db } = makeDb();
    await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: 'sk' },
      'is 784-1990-1234567-1 eligible?'
    );
    expect(h.embedTexts).toHaveBeenCalledWith(
      { provider: 'openai', apiKey: 'sk' },
      ['is [EID] eligible?']
    );
    expect(h.assertAiTransfer).toHaveBeenCalledWith(
      { accountId: 'acct', provider: 'openai' },
      'embedding',
      null,
      expect.any(Number)
    );
  });

  it('sends an OpenRouter key to OpenRouter, logged as openrouter (395)', async () => {
    const { db } = makeDb();
    h.assertAiTransfer.mockClear();
    await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: 'sk-or-v1-k', embeddingsProvider: 'openrouter' },
      'is it eligible?'
    );
    expect(h.assertAiTransfer).toHaveBeenCalledWith(
      { accountId: 'acct', provider: 'openrouter' },
      'embedding',
      null,
      expect.any(Number)
    );
    expect(h.embedTexts).toHaveBeenCalledWith(
      { provider: 'openrouter', apiKey: 'sk-or-v1-k' },
      ['is it eligible?']
    );
  });

  it('uses lexical FTS only when there is no embeddings key', async () => {
    const { db, state } = makeDb();
    state.fts = [{ id: 'f1', content: 'F1' }];
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: null },
      'q'
    );
    expect(out).toEqual(['F1']);
    expect(state.rpcCalls).toEqual(['match_ai_knowledge_fts']);
    expect(h.embedTexts).not.toHaveBeenCalled();
  });

  it('uses semantic search when an embeddings key is present', async () => {
    const { db, state } = makeDb();
    state.semantic = [
      { id: 's1', content: 'S1' },
      { id: 's2', content: 'S2' },
      { id: 's3', content: 'S3' },
    ];
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q',
      3
    );
    expect(out).toEqual(['S1', 'S2', 'S3']);
    expect(h.embedTexts).toHaveBeenCalledTimes(1);
    // Enough semantic hits → no FTS top-up.
    expect(state.rpcCalls).toEqual(['match_ai_knowledge_semantic']);
  });

  it('tops up with FTS and dedupes when semantic is short', async () => {
    const { db, state } = makeDb();
    state.semantic = [
      { id: 's1', content: 'S1' },
      { id: 's2', content: 'S2' },
    ];
    state.fts = [
      { id: 's2', content: 'S2-dup' }, // dedup by id
      { id: 'f1', content: 'F1' },
    ];
    const out = await retrieveKnowledge(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q',
      3
    );
    expect(out).toEqual(['S1', 'S2', 'F1']);
    expect(state.rpcCalls).toEqual([
      'match_ai_knowledge_semantic',
      'match_ai_knowledge_fts',
    ]);
  });
});

describe('retrieveKnowledgeScored', () => {
  it('reports no knowledge base when the account has no chunks', async () => {
    const { db, state } = makeDb();
    state.chunkCount = 0;
    const out = await retrieveKnowledgeScored(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q'
    );
    expect(out).toEqual({
      excerpts: [],
      passages: [],
      bestSimilarity: null,
      hasKnowledgeBase: false,
    });
  });

  it('converts the best pgvector distance into a similarity', async () => {
    const { db, state } = makeDb();
    state.semantic = [
      { id: 's1', content: 'S1', distance: 0.55 },
      { id: 's2', content: 'S2', distance: 0.8 },
    ];
    const out = await retrieveKnowledgeScored(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q',
      2
    );
    expect(out.hasKnowledgeBase).toBe(true);
    expect(out.excerpts).toEqual(['S1', 'S2']);
    expect(out.bestSimilarity).toBeCloseTo(0.45, 5);
    // Each passage keeps its own id and score, for the TypeSafe passage filter.
    expect(out.passages.map((p) => p.id)).toEqual(['s1', 's2']);
    expect(out.passages[1]!.similarity).toBeCloseTo(0.2, 5);
  });

  it('has no similarity on the lexical-only path', async () => {
    const { db, state } = makeDb();
    state.fts = [{ id: 'f1', content: 'F1' }];
    const out = await retrieveKnowledgeScored(
      db,
      'acct',
      { embeddingsApiKey: null },
      'q'
    );
    expect(out).toEqual({
      excerpts: ['F1'],
      passages: [{ id: 'f1', content: 'F1', similarity: null }],
      bestSimilarity: null,
      hasKnowledgeBase: true,
    });
  });

  it('has no similarity when the semantic path fails and FTS fills in', async () => {
    const { db, state } = makeDb();
    h.embedTexts.mockRejectedValueOnce(new Error('embed down'));
    state.fts = [{ id: 'f1', content: 'F1' }];
    const out = await retrieveKnowledgeScored(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q'
    );
    expect(out.excerpts).toEqual(['F1']);
    expect(out.bestSimilarity).toBeNull();
    expect(out.hasKnowledgeBase).toBe(true);
  });

  it('returns an empty excerpt list (KB present) when nothing matches lexically', async () => {
    const { db } = makeDb();
    const out = await retrieveKnowledgeScored(
      db,
      'acct',
      { embeddingsApiKey: null },
      'q'
    );
    expect(out).toEqual({
      excerpts: [],
      passages: [],
      bestSimilarity: null,
      hasKnowledgeBase: true,
    });
  });
});

describe('ingestDocument', () => {
  it('embeds chunks when a key is present', async () => {
    const { db, state } = makeDb();
    await ingestDocument(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'doc-1',
      'hello world'
    );
    expect(h.embedTexts).toHaveBeenCalledTimes(1);
    expect(state.deletedFor).toBe('doc-1');
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted![0].embedding).toBe('[0,0]'); // literal from mocked embed
    expect(state.inserted![0].account_id).toBe('acct');
  });

  it('stores chunks without embeddings when there is no key', async () => {
    const { db, state } = makeDb();
    await ingestDocument(
      db,
      'acct',
      { embeddingsApiKey: null },
      'doc-1',
      'hello world'
    );
    expect(h.embedTexts).not.toHaveBeenCalled();
    expect(state.inserted![0].embedding).toBeNull();
  });

  it('deletes existing chunks and inserts nothing for empty content', async () => {
    const { db, state } = makeDb();
    await ingestDocument(
      db,
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'doc-1',
      '   '
    );
    expect(state.deletedFor).toBe('doc-1');
    expect(state.inserted).toBeNull();
    expect(h.embedTexts).not.toHaveBeenCalled();
  });

  it('still stores lexical chunks when embedding fails, then rethrows', async () => {
    const { db, state } = makeDb();
    h.embedTexts.mockRejectedValueOnce(new Error('rate limited'));
    await expect(
      ingestDocument(
        db,
        'acct',
        { embeddingsApiKey: 'sk-x' },
        'doc-1',
        'hello world'
      )
    ).rejects.toThrow('rate limited');
    // Chunks were inserted (lexical search works) despite the embed failure…
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted![0].embedding).toBeNull();
  });
});

describe('retrieveKnowledgeScored: a failed search says so', () => {
  const ask = (
    db: Parameters<typeof retrieveKnowledgeScored>[0],
    embeddingsApiKey: string | null = 'sk-x'
  ) => retrieveKnowledgeScored(db, 'acct', { embeddingsApiKey }, 'the fee?');

  it('a count error is not "no knowledge base"', async () => {
    const db = {
      from: () => ({
        select: () => ({
          eq: async () => ({ count: null, error: { message: 'timeout' } }),
        }),
      }),
    } as unknown as Parameters<typeof retrieveKnowledgeScored>[0];
    expect((await ask(db)).failed).toBe(true);
  });

  it('an embeddings failure and a semantic RPC error, with a key', async () => {
    const { db, state } = makeDb();
    state.fts = [{ id: 'f', content: 'hit' }];
    h.embedTexts.mockRejectedValueOnce(new Error('quota'));
    const r = await ask(db);
    expect(r).toMatchObject({ failed: true, excerpts: ['hit'] });

    const rpc = async (name: string) =>
      name === 'match_ai_knowledge_semantic'
        ? { data: null, error: { message: 'boom' } }
        : { data: [], error: null };
    const broken = Object.assign({}, db, { rpc }) as typeof db;
    expect((await ask(broken)).failed).toBe(true);
  });

  it('a full-text failure, when nothing else was found', async () => {
    const { db } = makeDb();
    const rpc = (semantic: unknown[]) => async (name: string) =>
      name === 'match_ai_knowledge_fts'
        ? { data: null, error: { message: 'timeout' } }
        : { data: semantic, error: null };
    const alone = Object.assign({}, db, { rpc: rpc([]) }) as typeof db;
    expect((await ask(alone, null)).failed).toBe(true);
    const topUp = Object.assign({}, db, {
      rpc: rpc([{ id: 's', content: 'found', distance: 0.1 }]),
    }) as typeof db;
    h.embedTexts.mockResolvedValueOnce([[0.1]]);
    expect((await ask(topUp)).failed).toBeUndefined();
  });

  it('not without a key, nor when the search worked', async () => {
    expect((await ask(makeDb().db, null)).failed).toBeUndefined();
    expect((await ask(makeDb().db)).failed).toBeUndefined();
  });
});

describe('ingestDocument: replacing the chunks', () => {
  function chunksDb(fail?: 'delete' | 'insert') {
    const steps: string[] = [];
    h.embedTexts.mockImplementation(async (_k: string, t: string[]) => {
      steps.push('embed');
      return t.map(() => [0, 0]);
    });
    const answer = (step: 'delete' | 'insert') => {
      steps.push(step);
      return { error: fail === step ? { message: 'db down' } : null };
    };
    const db = {
      from: () => ({
        delete: () => ({ eq: async () => answer('delete') }),
        insert: async () => answer('insert'),
      }),
    } as unknown as Parameters<typeof ingestDocument>[0];
    return { db, steps };
  }
  const run = (db: Parameters<typeof ingestDocument>[0]) =>
    ingestDocument(db, 'acct', { embeddingsApiKey: 'sk-x' }, 'doc-1', 'hello');

  it('embeds before it deletes the old chunks', async () => {
    const { db, steps } = chunksDb();
    await run(db);
    expect(steps).toEqual(['embed', 'delete', 'insert']);
  });

  it.each([
    ['delete', 'still answers from it'],
    ['insert', 'is not indexed'],
  ] as const)('a failed %s says what the AI has now', async (fail, words) => {
    const err = await run(chunksDb(fail).db).catch((e: unknown) => e);
    expect(ingestWarning('Saved', err)).toContain(words);
    expect(ingestWarning('Saved', err)).not.toContain('still works');
  });
});
