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
