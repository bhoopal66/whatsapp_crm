// POST /api/v1/calls/{id}/analysis: needs calls:transcripts; opened like
// the transcript (404, creator 403, log row first naming creator and
// key, 409 when not playable); none logs nothing; coaching only with
// calls:coaching and never about the creator's own call.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  call: null as Record<string, unknown> | null,
  profile: null as Record<string, unknown> | null,
  analyses: [] as (Record<string, unknown> | null)[],
  inserts: [] as Record<string, unknown>[],
  insertError: null as { code: string } | null,
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { POST } from './route';

const CALL = '11111111-1111-4111-8111-111111111111';
const CREATOR = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';
const ROW = {
  insights: {
    sentiment: { overall: 'neutral', summary: 's' },
    keyPhrases: [],
    painPoints: ['fees'],
    opportunities: [],
    competitorMentions: [],
    engagement: { level: 'medium', summary: 'e' },
    nextSteps: [],
  },
  coaching: { score: 6, strengths: ['a'], improvements: ['b'] },
  locale: 'en',
  created_at: '2026-12-07T08:00:00+00:00',
};

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      for (const f of ['eq', 'neq', 'is', 'select']) b[f] = () => b;
      Object.assign(b, {
        insert: async (row: Record<string, unknown>) => {
          m.inserts.push(row);
          return { error: m.insertError };
        },
        maybeSingle: async () => {
          if (table === 'calls') return { data: m.call, error: null };
          if (table === 'profiles') return { data: m.profile, error: null };
          if (table === 'call_analyses')
            return { data: m.analyses.shift() ?? null, error: null };
          return { data: null, error: null };
        },
      });
      return b;
    },
  };
}

const post = (id = CALL) =>
  POST(
    new Request(`http://x/api/v1/calls/${id}/analysis`, { method: 'POST' }),
    {
      params: Promise.resolve({ id }),
    }
  );
const key = (scopes: string[], createdBy: string | null = CREATOR) =>
  m.requireApiKey.mockResolvedValue({
    accountId: 'acct',
    keyId: 'key-1',
    createdBy,
    scopes,
    supabase: db(),
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.call = { id: CALL, direction: 'inbound', user_id: AGENT };
  m.profile = { account_role: 'admin', may_review_all_calls: false };
  m.analyses = [ROW, ROW];
  m.inserts = [];
  m.insertError = null;
  key(['calls:transcripts']);
});

describe('POST /api/v1/calls/{id}/analysis', () => {
  it('logs the read against the creator and key, then answers insights only', async () => {
    const res = await post();
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'calls:transcripts'
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { data } = await res.json();
    expect(data.status).toBe('done');
    expect(data.analysis.insights.pain_points).toEqual(['fees']);
    expect(data.analysis.coaching).toBeNull();
    expect(m.inserts).toEqual([
      {
        call_id: CALL,
        account_id: 'acct',
        user_id: CREATOR,
        action: 'transcript',
        api_key_id: 'key-1',
      },
    ]);
  });

  it('adds coaching with calls:coaching', async () => {
    key(['calls:transcripts', 'calls:coaching']);
    const { data } = await (await post()).json();
    expect(data.analysis.coaching).toEqual({
      score: 6,
      strengths: ['a'],
      improvements: ['b'],
    });
  });

  it('never sends coaching about the key creator’s own call', async () => {
    key(['calls:transcripts', 'calls:coaching']);
    m.call = { id: CALL, direction: 'inbound', user_id: CREATOR };
    const { data } = await (await post()).json();
    expect(data.analysis.coaching).toBeNull();
  });

  it('answers none without logging when there is no analysis', async () => {
    m.analyses = [null];
    const { data } = await (await post()).json();
    expect(data).toEqual({ status: 'none' });
    expect(m.inserts).toEqual([]);
  });

  it('is 404 for a call it cannot see, 403 for a creator who no longer sees every call', async () => {
    m.call = null;
    expect((await post()).status).toBe(404);
    m.call = { id: CALL, user_id: AGENT };
    m.profile = { account_role: 'agent', may_review_all_calls: false };
    expect((await post()).status).toBe(403);
    expect(m.inserts).toEqual([]);
  });

  it('sends nothing when the recording cannot be opened (409)', async () => {
    m.insertError = { code: '55000' };
    const res = await post();
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toContain('fees');
  });
});
