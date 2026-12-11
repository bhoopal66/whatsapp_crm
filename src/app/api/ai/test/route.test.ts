import { beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'acc-1', userId: 'u-1' }),
  toErrorResponse: (err: unknown) => {
    throw err;
  },
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ctx.client,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: vi.fn(),
  RATE_LIMITS: {},
}));
const checks = vi.hoisted(() => ({
  sent: [] as { provider: string; apiKey: string }[],
}));
vi.mock('@/lib/ai/validate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/validate')>()),
  validateAiCredentials: async (c: { provider: string; apiKey: string }) => {
    checks.sent.push({ provider: c.provider, apiKey: c.apiKey });
  },
}));
const embeds = vi.hoisted(() => ({
  sent: [] as { provider: string; apiKey: string }[],
}));
vi.mock('@/lib/ai/embeddings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/embeddings')>()),
  embedTexts: async (c: { provider: string; apiKey: string }) => {
    embeds.sent.push({ provider: c.provider, apiKey: c.apiKey });
    return [[0]];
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
import { POST } from './route';

// Production's shape: an OpenAI workspace with a stored key.
const STORED = {
  id: 'c-1',
  provider: 'openai',
  model: 'gpt-x',
  api_key: encrypt('sk-openai'),
  updated_at: 'v1',
};

const testKey = (body: object) =>
  POST(
    new Request('http://x/api/ai/test', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  );

beforeEach(() => {
  ctx.client = settingsTable(STORED).client;
  checks.sent = [];
  embeds.sent = [];
  decrypts.count = 0;
});

// 395: the embeddings key's Test follows the same rule.
describe('Test key for the embeddings key', () => {
  const OR_STORED = {
    ...STORED,
    embeddings_api_key: encrypt('sk-or-v1-stored'),
    embeddings_provider: 'openrouter',
  };

  it('refuses to send a stored OpenRouter key to OpenAI', async () => {
    ctx.client = settingsTable(OR_STORED).client;
    const res = await testKey({
      kind: 'embeddings',
      embeddings_provider: 'openai',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Enter an OpenAI embeddings key',
    });
    expect(decrypts.count).toBe(0);
    expect(embeds.sent).toEqual([]);
  });

  it('refuses to send a stored pre-395 (OpenAI) key to OpenRouter', async () => {
    ctx.client = settingsTable({
      ...STORED,
      embeddings_api_key: encrypt('sk-openai-emb'),
    }).client;
    const res = await testKey({
      kind: 'embeddings',
      embeddings_provider: 'openrouter',
    });
    expect(res.status).toBe(400);
    expect(embeds.sent).toEqual([]);
  });

  it('re-tests the stored key with its own provider', async () => {
    ctx.client = settingsTable(OR_STORED).client;
    const res = await testKey({
      kind: 'embeddings',
      embeddings_provider: 'openrouter',
    });
    expect(res.status).toBe(200);
    expect(embeds.sent).toEqual([
      { provider: 'openrouter', apiKey: 'sk-or-v1-stored' },
    ]);
    expect(checks.sent).toEqual([]);
  });

  it('tests a new key with the chosen provider', async () => {
    const res = await testKey({
      kind: 'embeddings',
      embeddings_provider: 'openrouter',
      embeddings_api_key: 'sk-or-v1-new',
    });
    expect(res.status).toBe(200);
    expect(embeds.sent).toEqual([
      { provider: 'openrouter', apiKey: 'sk-or-v1-new' },
    ]);
    expect(decrypts.count).toBe(0);
  });
});

// A key is only ever sent to the provider it was entered for.
describe('Test key never sends the stored key to another provider', () => {
  it.each([
    ['deepseek', 'Enter a DeepSeek key'],
    ['anthropic', 'Enter an Anthropic key'],
  ])(
    'testing %s without a key is refused before the stored key is read',
    async (provider, message) => {
      const res = await testKey({ provider, model: 'm-1' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: message });
      expect(decrypts.count).toBe(0);
      expect(checks.sent).toEqual([]);
    }
  );

  it('the saved provider without a key re-tests the stored key', async () => {
    const res = await testKey({ provider: 'openai', model: 'gpt-y' });
    expect(res.status).toBe(200);
    expect(checks.sent).toEqual([{ provider: 'openai', apiKey: 'sk-openai' }]);
  });

  it('another provider with a new key tests that key', async () => {
    const res = await testKey({
      provider: 'deepseek',
      model: 'deepseek-flash',
      api_key: 'sk-deepseek',
    });
    expect(res.status).toBe(200);
    expect(checks.sent).toEqual([
      { provider: 'deepseek', apiKey: 'sk-deepseek' },
    ]);
    expect(decrypts.count).toBe(0);
  });

  it('with nothing stored it still asks for a key', async () => {
    ctx.client = settingsTable(null).client;
    const res = await testKey({
      provider: 'deepseek',
      model: 'deepseek-flash',
    });
    expect(res.status).toBe(400);
    expect(checks.sent).toEqual([]);
  });
});

// 414: Ollama takes no key, so Test never reads or sends a stored one.
describe('Test connection for Ollama', () => {
  it('tests Ollama without reading the stored OpenAI key', async () => {
    const res = await testKey({ provider: 'ollama', model: 'gemma4:9b' });
    expect(res.status).toBe(200);
    expect(decrypts.count).toBe(0);
    expect(checks.sent).toEqual([{ provider: 'ollama', apiKey: '' }]);
  });

  it('ignores a key sent with Ollama', async () => {
    const res = await testKey({
      provider: 'ollama',
      model: 'gemma4:9b',
      api_key: 'sk-typed',
    });
    expect(res.status).toBe(200);
    expect(checks.sent).toEqual([{ provider: 'ollama', apiKey: '' }]);
  });

  it('works with no configuration saved yet', async () => {
    ctx.client = settingsTable(null).client;
    const res = await testKey({ provider: 'ollama', model: 'gemma4:9b' });
    expect(res.status).toBe(200);
    expect(checks.sent).toEqual([{ provider: 'ollama', apiKey: '' }]);
  });
});
