import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    supabase: ctx.client,
    accountId: 'acc-1',
    userId: 'u-1',
  }),
  getCurrentAccount: async () => ({
    supabase: ctx.client,
    accountId: 'acc-1',
  }),
  assertSalesAccess: (x: unknown) => x,
  toErrorResponse: (err: unknown) => {
    throw err;
  },
}));
// The key columns and the write are the server's (329).
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ctx.client,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: {},
}));
const checks = vi.hoisted(() => ({
  during: () => {},
  sent: [] as { provider: string; apiKey: string }[],
}));
vi.mock('@/lib/ai/validate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/validate')>()),
  validateAiCredentials: async (c: { provider: string; apiKey: string }) => {
    checks.sent.push({ provider: c.provider, apiKey: c.apiKey });
    checks.during();
  },
}));
const embeds = vi.hoisted(() => ({
  sent: [] as { provider: string; apiKey: string }[],
}));
vi.mock('@/lib/ai/embeddings', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/ai/embeddings')>();
  return {
    ...real,
    // The real key/provider check, without the network.
    embedTexts: async (c: {
      provider: 'openai' | 'openrouter';
      apiKey: string;
    }) => {
      const mismatch = real.embeddingsKeyMismatch(c.provider, c.apiKey);
      if (mismatch) {
        const { AiError } = await import('@/lib/ai/types');
        throw new AiError(mismatch, { code: 'embeddings_key_mismatch' });
      }
      embeds.sent.push({ provider: c.provider, apiKey: c.apiKey });
      return [[0]];
    },
  };
});
const decrypts = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/lib/whatsapp/encryption', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('@/lib/whatsapp/encryption')>();
  return {
    ...real,
    decrypt: (v: string) => {
      decrypts.count += 1;
      return real.decrypt(v);
    },
  };
});

import { encrypt } from '@/lib/whatsapp/encryption';
import { settingsTable } from '@/test/settings-table';
import { GET, POST } from './route';

const STORED = {
  id: 'c-1',
  provider: 'openai',
  model: 'gpt-x',
  system_prompt: 'theirs',
  api_key: encrypt('sk-1'),
  updated_at: 'v2',
};
// A model change, so the save checks the key with the provider first.
const BODY = { provider: 'openai', model: 'gpt-y', system_prompt: 'mine' };

const save = (extra: object) =>
  POST(
    new Request('http://x/api/ai/config', {
      method: 'POST',
      body: JSON.stringify({ ...BODY, api_key: 'sk-2', ...extra }),
    })
  );

beforeEach(() => {
  checks.during = () => {};
  checks.sent = [];
  embeds.sent = [];
  decrypts.count = 0;
});

describe('the AI configuration save is version-checked', () => {
  it('GET says which version it read', async () => {
    ctx.client = settingsTable(STORED).client;
    expect(await (await GET()).json()).toMatchObject({
      configured: true,
      updated_at: 'v2',
    });
  });

  it('saves over the version it was loaded from, and answers the new one', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await save({ expectedUpdatedAt: 'v2' });
    expect(res.status).toBe(200);
    expect(table.row?.system_prompt).toBe('mine');
    expect((await res.json()).updated_at).toBe(table.row?.updated_at);
  });

  it.each([
    ['an older version', 'v1'],
    ['a form that found no configuration', null],
  ])('%s answers 409 and writes nothing', async (_name, expected) => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await save({ expectedUpdatedAt: expected });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('STALE');
    expect(table.writes).toEqual([]);
  });

  it('a save made while the key is being checked is not overwritten', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    checks.during = () => {
      table.row = { ...STORED, system_prompt: 'newer', updated_at: 'v3' };
    };
    const res = await save({ expectedUpdatedAt: 'v2' });
    expect(res.status).toBe(409);
    expect(table.row?.system_prompt).toBe('newer');
  });

  it('a save that keeps the stored key is held to its version, sent or not', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    // Another admin switches to DeepSeek with its own key meanwhile.
    const theirs = encrypt('sk-ds');
    checks.during = () => {
      table.row = {
        ...STORED,
        provider: 'deepseek',
        api_key: theirs,
        updated_at: 'v3',
      };
    };
    const res = await save({ api_key: '' });
    expect(res.status).toBe(409);
    expect(table.row?.provider).toBe('deepseek');
    expect(table.row?.api_key).toBe(theirs);
  });

  it('an older client that sends no version still saves', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    expect((await save({})).status).toBe(200);
    expect(table.row?.system_prompt).toBe('mine');
  });

  it('the first save still creates the configuration', async () => {
    const { table, client } = settingsTable(null);
    ctx.client = client;
    expect((await save({ expectedUpdatedAt: null })).status).toBe(200);
    expect(table.row?.system_prompt).toBe('mine');
  });
});

// A key is only ever sent to the provider it was entered for: the stored
// OpenAI key must never reach DeepSeek (or Anthropic).
describe('a provider switch needs the new provider key', () => {
  const noKey = (extra: object) =>
    POST(
      new Request('http://x/api/ai/config', {
        method: 'POST',
        body: JSON.stringify({ ...BODY, ...extra }),
      })
    );

  it.each([
    ['deepseek', 'Enter a DeepSeek key'],
    ['anthropic', 'Enter an Anthropic key'],
  ])(
    'switching to %s without a key is refused before the stored key is read',
    async (provider, message) => {
      const { table, client } = settingsTable(STORED);
      ctx.client = client;
      const res = await noKey({ provider, model: 'm-1' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: message });
      expect(decrypts.count).toBe(0);
      expect(checks.sent).toEqual([]);
      expect(table.writes).toEqual([]);
    }
  );

  it('the same provider without a key still checks and saves the stored key', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await noKey({});
    expect(res.status).toBe(200);
    expect(checks.sent).toEqual([{ provider: 'openai', apiKey: 'sk-1' }]);
    expect(table.row?.system_prompt).toBe('mine');
  });

  it('switching with a new key checks the new key with the new provider', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await save({ provider: 'deepseek', model: 'deepseek-flash' });
    expect(res.status).toBe(200);
    expect(checks.sent).toEqual([{ provider: 'deepseek', apiKey: 'sk-2' }]);
    expect(decrypts.count).toBe(0);
    expect(table.row?.provider).toBe('deepseek');
  });
});

// Migration 418: OpenRouter takes its own key like any other provider;
// Ollama takes none, and a key stored for another provider is dropped,
// never kept beside it or sent to the Ollama server.
describe('OpenRouter and Ollama (418)', () => {
  const noKey = (extra: object) =>
    POST(
      new Request('http://x/api/ai/config', {
        method: 'POST',
        body: JSON.stringify({ ...BODY, ...extra }),
      })
    );

  it('switching to OpenRouter without a key is refused before the stored key is read', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await noKey({ provider: 'openrouter', model: 'm-1' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Enter an OpenRouter key' });
    expect(decrypts.count).toBe(0);
    expect(table.writes).toEqual([]);
  });

  it('switching to OpenRouter with its key checks that key with OpenRouter', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await save({
      provider: 'openrouter',
      model: 'openai/gpt-oss-120b',
    });
    expect(res.status).toBe(200);
    expect(checks.sent).toEqual([{ provider: 'openrouter', apiKey: 'sk-2' }]);
    expect(table.row?.provider).toBe('openrouter');
  });

  it('switching to Ollama needs no key, never reads the stored one, and drops it', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await noKey({ provider: 'ollama', model: 'gemma4:9b' });
    expect(res.status).toBe(200);
    expect(decrypts.count).toBe(0);
    expect(checks.sent).toEqual([{ provider: 'ollama', apiKey: '' }]);
    expect(table.row?.provider).toBe('ollama');
    // The OpenAI key is gone: the row holds an encrypted empty string.
    expect(table.row?.api_key).not.toBe(STORED.api_key);
    const { decrypt } = await import('@/lib/whatsapp/encryption');
    expect(decrypt(table.row?.api_key as string)).toBe('');
  });

  it('a key sent with Ollama is ignored, never checked or stored', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await save({ provider: 'ollama', model: 'gemma4:9b' });
    expect(res.status).toBe(200);
    expect(checks.sent).toEqual([{ provider: 'ollama', apiKey: '' }]);
    const { decrypt } = await import('@/lib/whatsapp/encryption');
    expect(decrypt(table.row?.api_key as string)).toBe('');
  });

  it('the first save of an Ollama configuration needs no key', async () => {
    const { table, client } = settingsTable(null);
    ctx.client = client;
    const res = await noKey({
      provider: 'ollama',
      model: 'gemma4:9b',
      expectedUpdatedAt: null,
    });
    expect(res.status).toBe(200);
    expect(table.row?.provider).toBe('ollama');
    const { decrypt } = await import('@/lib/whatsapp/encryption');
    expect(decrypt(table.row?.api_key as string)).toBe('');
  });
});

// Migration 395: the embeddings key may be an OpenRouter key, and like the
// chat key it is only ever sent to the provider it was entered for.
describe('the embeddings provider', () => {
  const OR_STORED = {
    ...STORED,
    embeddings_api_key: encrypt('sk-or-v1-stored'),
    embeddings_provider: 'openrouter',
  };
  // No model change and no chat key: only the embeddings part is at issue.
  const send = (extra: object) =>
    POST(
      new Request('http://x/api/ai/config', {
        method: 'POST',
        body: JSON.stringify({ provider: 'openai', model: 'gpt-x', ...extra }),
      })
    );

  it('GET answers the stored provider, read through the session', async () => {
    const { client } = settingsTable(OR_STORED);
    // The session's select sees only the columns it names.
    ctx.client = {
      from: () => ({
        select: (columns: string) => {
          const q = client.from().select();
          const names = columns.split(',').map((c) => c.trim());
          return {
            eq: () => ({
              maybeSingle: async () => {
                const { data, error } = await q.maybeSingle();
                const row = data as Record<string, unknown> | null;
                return {
                  data: row
                    ? Object.fromEntries(names.map((n) => [n, row[n]]))
                    : null,
                  error,
                };
              },
            }),
          };
        },
      }),
    };
    const body = await (await GET()).json();
    expect(body.embeddings_provider).toBe('openrouter');
    expect(body.has_embeddings_key).toBe(true);
  });

  it('a new OpenRouter key is checked with OpenRouter and the provider written', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await send({
      embeddings_provider: 'openrouter',
      embeddings_api_key: 'sk-or-v1-new',
    });
    expect(res.status).toBe(200);
    expect(embeds.sent).toEqual([
      { provider: 'openrouter', apiKey: 'sk-or-v1-new' },
    ]);
    expect(table.row?.embeddings_provider).toBe('openrouter');
  });

  it('switching provider without a new key is refused before the stored key is read', async () => {
    const { table, client } = settingsTable(OR_STORED);
    ctx.client = client;
    const res = await send({ embeddings_provider: 'openai' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Enter an OpenAI embeddings key',
    });
    expect(decrypts.count).toBe(0);
    expect(embeds.sent).toEqual([]);
    expect(table.writes).toEqual([]);
  });

  it('a switch that removes the stored key is allowed', async () => {
    const { table, client } = settingsTable(OR_STORED);
    ctx.client = client;
    const res = await send({
      embeddings_provider: 'openai',
      embeddings_api_key: null,
    });
    expect(res.status).toBe(200);
    expect(table.row?.embeddings_api_key).toBeNull();
    expect(table.row?.embeddings_provider).toBe('openai');
  });

  it('an unknown provider is refused', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await send({ embeddings_provider: 'cohere' });
    expect(res.status).toBe(400);
    expect(table.writes).toEqual([]);
  });

  it('keeping the stored key holds the provider to the version read', async () => {
    const { table, client } = settingsTable(OR_STORED);
    ctx.client = client;
    // Another admin switches the embeddings key to OpenAI meanwhile; the
    // chat key is new here, so only the embeddings rule holds the write.
    const theirs = encrypt('sk-openai-emb');
    checks.during = () => {
      table.row = {
        ...OR_STORED,
        embeddings_api_key: theirs,
        embeddings_provider: 'openai',
        updated_at: 'v3',
      };
    };
    const res = await send({
      api_key: 'sk-2',
      embeddings_provider: 'openrouter',
    });
    expect(res.status).toBe(409);
    expect(table.row?.embeddings_provider).toBe('openai');
    expect(table.row?.embeddings_api_key).toBe(theirs);
  });
});

describe('the owner-draft wait (432)', () => {
  it('saves the minutes, and null to switch it off', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    expect(
      (await save({ expectedUpdatedAt: 'v2', owner_draft_minutes: 30 })).status
    ).toBe(200);
    expect(table.row?.owner_draft_minutes).toBe(30);
    const next = table.row?.updated_at;
    expect(
      (await save({ expectedUpdatedAt: next, owner_draft_minutes: null }))
        .status
    ).toBe(200);
    expect(table.row?.owner_draft_minutes).toBeNull();
  });

  it('refuses minutes the database would refuse, and writes nothing', async () => {
    const { table, client } = settingsTable(STORED);
    ctx.client = client;
    const res = await save({ expectedUpdatedAt: 'v2', owner_draft_minutes: 4 });
    expect(res.status).toBe(400);
    expect(table.writes).toEqual([]);
  });
});

describe('the columns GET asks for', () => {
  const migrations = join(process.cwd(), 'supabase/migrations');
  const sql = readdirSync(migrations)
    .map((name) => readFileSync(join(migrations, name), 'utf8'))
    .filter((text) => text.includes('ai_configs'))
    .join('\n');

  // A select naming one unknown column fails as a whole, and the fakes
  // here don't check names.
  it('are all columns a migration gives ai_configs, before and after 439', async () => {
    const asked: string[][] = [];
    const table = settingsTable(STORED);
    ctx.client = {
      from: () => ({
        select: (columns: string) => {
          asked.push(columns.split(',').map((c) => c.trim()));
          const refused = columns.includes('reply_proof')
            ? { code: '42703', message: 'column "reply_proof" does not exist' }
            : null;
          const q = table.client.from().select();
          return {
            eq: () => ({
              maybeSingle: async () =>
                refused ? { data: null, error: refused } : q.maybeSingle(),
            }),
          };
        },
      }),
    };
    expect(await (await GET()).json()).toMatchObject({ provider: 'openai' });
    const [after439, before439] = asked;
    expect(after439).toContain('reply_proof_max_questions');
    expect(before439).toContain('provider');
    for (const column of after439)
      expect(sql, column).toMatch(new RegExp(`\\b${column}\\b`));
    expect(after439.filter((c) => !c.startsWith('reply_proof'))).toEqual(
      before439
    );
  });
});

describe('before database update 439 is applied', () => {
  const nameProof = (code: string) => ({
    code,
    message:
      code === 'PGRST204'
        ? "Could not find the 'reply_proof' column of 'ai_configs' in the schema cache"
        : 'column "reply_proof" of relation "ai_configs" does not exist',
  });
  const namesProof = (x: unknown) =>
    /reply_proof/.test(typeof x === 'string' ? x : Object.keys(x ?? {}).join());

  /** The table, but a select or write naming a reply_proof column fails. */
  function without439(
    initial: Parameters<typeof settingsTable>[0],
    code: string
  ) {
    const inner = settingsTable(initial);
    const failing = () => {
      const q = {
        eq: () => q,
        select: () => q,
        maybeSingle: async () => ({ data: null, error: nameProof(code) }),
        then: (resolve: (v: unknown) => void) =>
          resolve({ data: null, error: nameProof(code) }),
      };
      return q;
    };
    const client = {
      from: (name: string) => {
        const real = inner.client.from();
        void name;
        return {
          select: (cols?: string) =>
            namesProof(cols) ? failing() : real.select(),
          insert: (v: Record<string, unknown>) =>
            namesProof(v) ? failing() : real.insert(v),
          update: (v: Record<string, unknown>) =>
            namesProof(v) ? failing() : real.update(v),
        };
      },
    };
    return { table: inner.table, client };
  }

  it.each(['PGRST204', '42703'])(
    'GET reads again without the reply proof columns (%s)',
    async (code) => {
      ctx.client = without439(STORED, code).client;
      const body = await (await GET()).json();
      expect(body).toMatchObject({ configured: true, updated_at: 'v2' });
      expect(body).not.toHaveProperty('reply_proof');
    }
  );

  it.each(['PGRST204', '42703'])(
    'a save without the switch writes the rest, update and insert (%s)',
    async (code) => {
      const upd = without439(STORED, code);
      ctx.client = upd.client;
      const res = await save({
        expectedUpdatedAt: 'v2',
        reply_proof: false,
        reply_proof_max_words: 80,
      });
      expect(res.status).toBe(200);
      expect(upd.table.row?.system_prompt).toBe('mine');
      expect(upd.table.row).not.toHaveProperty('reply_proof');

      const ins = without439(null, code);
      ctx.client = ins.client;
      expect((await save({ reply_proof: false })).status).toBe(200);
      expect(ins.table.row?.system_prompt).toBe('mine');
      expect(ins.table.row).not.toHaveProperty('reply_proof');
    }
  );

  it.each([
    ['an update', STORED],
    ['an insert', null],
  ])(
    'switching the checklist on is refused for %s, nothing saved',
    async (_n, initial) => {
      const { table, client } = without439(initial, 'PGRST204');
      ctx.client = client;
      const res = await save({
        expectedUpdatedAt: initial ? 'v2' : null,
        reply_proof: true,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/update 439/);
      expect(table.writes).toEqual([]);
    }
  );
});
