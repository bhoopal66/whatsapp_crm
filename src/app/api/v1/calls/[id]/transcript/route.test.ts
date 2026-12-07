// POST /api/v1/calls/{id}/transcript: needs calls:transcripts; a call
// it cannot see is 404; the key's creator must still see every call
// (403); no text leaves without a call_access_log row naming the creator
// and the key, and a refused row (not playable) sends no text (409).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  call: null as Record<string, unknown> | null,
  profile: null as Record<string, unknown> | null,
  transcripts: [] as (Record<string, unknown> | null)[],
  inserts: [] as Record<string, unknown>[],
  insertError: null as { code: string } | null,
  calls: [] as [string, string, unknown[]][],
  order: [] as string[],
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));

import { POST } from './route';

const CALL = '11111111-1111-4111-8111-111111111111';
const CREATOR = '22222222-2222-4222-8222-222222222222';

function db() {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      for (const f of ['eq', 'neq', 'is'])
        b[f] = (...args: unknown[]) => {
          m.calls.push([table, f, args]);
          return b;
        };
      let cols = '';
      Object.assign(b, {
        select: (c?: string) => {
          cols = c ?? '';
          return b;
        },
        not: () => b,
        insert: async (row: Record<string, unknown>) => {
          m.order.push(`${table}:insert`);
          m.inserts.push(row);
          return { error: m.insertError };
        },
        maybeSingle: async () => {
          if (table === 'calls') return { data: m.call, error: null };
          if (table === 'profiles') return { data: m.profile, error: null };
          if (table === 'call_transcripts') {
            m.order.push(`${table}:select(${cols})`);
            // transcripts[0] is what is there before the log row, [1] what
            // is there after it: only a select that names `body` gets [1],
            // and a before-the-log select never sees a body.
            if (cols.split(/,\s*/).includes('body'))
              return { data: m.transcripts[1] ?? null, error: null };
            const row = m.transcripts[0];
            if (!row) return { data: null, error: null };
            if (cols === 'call_id')
              return {
                data:
                  row.status === 'done' && row.body ? { call_id: CALL } : null,
                error: null,
              };
            return {
              data: {
                status: row.status,
                language: row.language,
                error: row.error,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      });
      return b;
    },
  };
}

const post = (id = CALL) =>
  POST(
    new Request(`http://x/api/v1/calls/${id}/transcript`, { method: 'POST' }),
    {
      params: Promise.resolve({ id }),
    }
  );
const json = async (res: Response) => ({
  status: res.status,
  body: await res.json(),
  cache: res.headers.get('cache-control'),
});
const DONE = {
  status: 'done',
  body: 'Hello, about the loan…',
  language: 'en',
  error: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  m.call = { id: CALL, direction: 'inbound', status: 'answered' };
  m.profile = { account_role: 'admin', may_review_all_calls: false };
  m.transcripts = [DONE, DONE];
  m.inserts = [];
  m.insertError = null;
  m.calls = [];
  m.order = [];
  m.requireApiKey.mockResolvedValue({
    accountId: 'acct',
    keyId: 'key-1',
    createdBy: CREATOR,
    supabase: db(),
  });
});

describe('POST /api/v1/calls/{id}/transcript', () => {
  it('logs the read against the creator and the key, then answers the text', async () => {
    const r = await json(await post());
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'calls:transcripts'
    );
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      status: 'done',
      text: 'Hello, about the loan…',
      language: 'en',
    });
    expect(r.cache).toBe('no-store');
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

  it('reads only a non-erased customer call of the key account', async () => {
    await post();
    expect(m.calls).toContainEqual(['calls', 'eq', ['account_id', 'acct']]);
    expect(m.calls).toContainEqual(['calls', 'neq', ['direction', 'internal']]);
    expect(m.calls).toContainEqual(['calls', 'is', ['erased_at', null]]);
  });

  it('answers 404 for a call it cannot see, logging nothing', async () => {
    m.call = null;
    expect((await post()).status).toBe(404);
    expect((await post('nope')).status).toBe(404);
    expect(m.inserts).toEqual([]);
  });

  it.each([
    ['an agent', { account_role: 'agent', may_review_all_calls: false }],
    ['a deactivated or missing member', null],
    [
      'a bank guest flagged as reviewer',
      { account_role: 'bank_guest', may_review_all_calls: true },
    ],
  ])(
    'refuses when the creator is %s (403), logging nothing',
    async (_, profile) => {
      m.profile = profile;
      const r = await json(await post());
      expect(r.status).toBe(403);
      expect(m.inserts).toEqual([]);
    }
  );

  it('accepts a call reviewer creator', async () => {
    m.profile = { account_role: 'agent', may_review_all_calls: true };
    expect((await post()).status).toBe(200);
  });

  it('refuses a key with no creator (403)', async () => {
    m.requireApiKey.mockResolvedValue({
      accountId: 'acct',
      keyId: 'key-1',
      createdBy: null,
      supabase: db(),
    });
    expect((await post()).status).toBe(403);
    expect(m.inserts).toEqual([]);
  });

  it.each([
    [null, 'none'],
    [{ status: 'working', body: null, error: null }, 'working'],
    [{ status: 'failed', body: null, error: 'unplayable' }, 'none'],
    [{ status: 'failed', body: null, error: 'too_long' }, 'failed'],
  ])(
    'answers the state without logging when there is no text',
    async (t, status) => {
      m.transcripts = [t];
      const r = await json(await post());
      expect(r.body.data).toEqual({ status });
      expect(m.inserts).toEqual([]);
    }
  );

  it('sends no text when the log refuses a recording that is not playable (409)', async () => {
    m.insertError = { code: '55000' };
    const r = await json(await post());
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).not.toContain('loan');
  });

  it('sends no text when the guard refuses the creator (403)', async () => {
    m.insertError = { code: '42501' };
    const r = await json(await post());
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain('loan');
  });

  it('loads no text before the access-log row exists', async () => {
    await post();
    const log = m.order.indexOf('call_access_log:insert');
    expect(log).toBeGreaterThan(-1);
    const bodyReads = m.order.flatMap((o, i) =>
      o.startsWith('call_transcripts:select') &&
      o.split(/[(),\s]+/).includes('body')
        ? [i]
        : []
    );
    expect(bodyReads).toHaveLength(1);
    expect(bodyReads[0]).toBeGreaterThan(log);
  });

  it('answers none when the text was erased between the log and the read', async () => {
    m.transcripts = [DONE, null];
    const r = await json(await post());
    expect(r.body.data).toEqual({ status: 'none' });
    expect(m.inserts).toHaveLength(1);
  });
});
