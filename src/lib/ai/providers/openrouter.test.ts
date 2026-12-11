import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_OUTPUT_TOKENS, OPENAI_REASONING_TOKENS } from '../defaults';
import { usageMicros } from '../model-prices';
import { generateOpenRouter, OPENROUTER_CHAT_URL } from './openrouter';
import type { ProviderArgs } from './shared';

// OpenRouter (413) speaks Chat Completions at its own URL, routes only to
// hosts that keep no data, and answers each call's cost. No real key, no
// real call: fetch is mocked.

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const base: ProviderArgs = {
  apiKey: 'sk-or-v1-test',
  model: 'openai/gpt-oss-120b',
  systemPrompt: 'Be brief.',
  messages: [{ role: 'user', content: 'hi' }],
  timeoutMs: 1000,
};

function ok(json: unknown): Response {
  return { ok: true, status: 200, json: async () => json } as Response;
}

function failed(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), { status });
}

function sent(): {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
} {
  const [url, init] = fetchMock.mock.calls[0];
  return { url, init, body: JSON.parse(init.body as string) };
}

const ANSWER = {
  choices: [
    {
      message: { role: 'assistant', content: 'Hello!' },
      finish_reason: 'stop',
    },
  ],
  usage: {
    prompt_tokens: 120,
    completion_tokens: 8,
    total_tokens: 128,
    cost: 0.000042,
  },
};

describe('the OpenRouter request', () => {
  beforeEach(() => fetchMock.mockResolvedValue(ok(ANSWER)));

  it('goes to openrouter.ai with the key as a bearer token', async () => {
    await generateOpenRouter(base);
    const { url, init } = sent();
    expect(url).toBe(OPENROUTER_CHAT_URL);
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer sk-or-v1-test'
    );
  });

  it('routes only to hosts that do not collect the data', async () => {
    await generateOpenRouter(base);
    expect(sent().body.provider).toEqual({ data_collection: 'deny' });
  });

  it('asks for the cost, and keeps reasoning short and out of the answer', async () => {
    await generateOpenRouter(base);
    expect(sent().body.usage).toEqual({ include: true });
    expect(sent().body.reasoning).toEqual({ effort: 'low', exclude: true });
  });

  it('caps the output with max_tokens, plus room for reasoning', async () => {
    await generateOpenRouter(base);
    expect(sent().body.max_tokens).toBe(
      MAX_OUTPUT_TOKENS + OPENAI_REASONING_TOKENS
    );
  });

  it('a tiny cap (the HR classifier) still leaves a reasoning model room to answer', async () => {
    await generateOpenRouter({ ...base, maxTokens: 20 });
    expect(sent().body.max_tokens).toBe(20 + OPENAI_REASONING_TOKENS);
  });

  it('sends the model id as given, the system prompt first', async () => {
    await generateOpenRouter(base);
    expect(sent().body.model).toBe('openai/gpt-oss-120b');
    expect(sent().body.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'hi' },
    ]);
  });
});

describe('the OpenRouter answer', () => {
  it('returns the text, the usage and the reported cost in micros', async () => {
    fetchMock.mockResolvedValue(ok(ANSWER));
    expect(await generateOpenRouter(base)).toEqual({
      text: 'Hello!',
      usage: {
        promptTokens: 120,
        completionTokens: 8,
        totalTokens: 128,
        costMicros: 42,
      },
      truncated: false,
    });
  });

  it('the spend cap counts the reported cost, not the price table', async () => {
    fetchMock.mockResolvedValue(ok(ANSWER));
    const { usage } = await generateOpenRouter(base);
    expect(usageMicros('openai/gpt-oss-120b', usage!)).toBe(42);
  });

  it('without a cost the usage has none, and the price table decides', async () => {
    fetchMock.mockResolvedValue(
      ok({ ...ANSWER, usage: { prompt_tokens: 1, completion_tokens: 1 } })
    );
    const { usage } = await generateOpenRouter(base);
    expect(usage).not.toHaveProperty('costMicros');
  });

  it('a cut-off answer is marked truncated', async () => {
    fetchMock.mockResolvedValue(
      ok({
        choices: [{ message: { content: 'half' }, finish_reason: 'length' }],
      })
    );
    expect((await generateOpenRouter(base)).truncated).toBe(true);
  });
});

describe('OpenRouter errors', () => {
  it('402 is an account out of credits', async () => {
    fetchMock.mockResolvedValue(failed(402, 'Insufficient credits'));
    await expect(generateOpenRouter(base)).rejects.toMatchObject({
      code: 'rate_limited',
      upstreamStatus: 402,
      message: 'OpenRouter account has no balance left',
    });
  });

  it('401 is an invalid key', async () => {
    fetchMock.mockResolvedValue(failed(401, 'No auth credentials found'));
    await expect(generateOpenRouter(base)).rejects.toMatchObject({
      code: 'invalid_key',
      status: 401,
      message: 'OpenRouter rejected the API key',
    });
  });

  it('a model no data-keeping-free host serves is a provider error', async () => {
    fetchMock.mockResolvedValue(
      failed(404, 'No endpoints found matching your data policy')
    );
    const err = await generateOpenRouter(base).catch((e) => e);
    expect(err).toMatchObject({ code: 'provider_error', upstreamStatus: 404 });
    expect(err.adminMessage).toContain('data policy');
  });
});
