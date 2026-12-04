import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_OUTPUT_TOKENS } from '../defaults';
import { generateDeepSeek } from './deepseek';
import type { ProviderArgs } from './shared';

// DeepSeek (390) speaks Chat Completions at its own URL, with thinking
// mode switched off and its own name for the output cap. No real key,
// no real call: fetch is mocked.

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const base: ProviderArgs = {
  apiKey: 'test-key',
  model: 'deepseek-flash',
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
    prompt_cache_hit_tokens: 100,
    prompt_cache_miss_tokens: 20,
  },
};

describe('the DeepSeek request', () => {
  beforeEach(() => fetchMock.mockResolvedValue(ok(ANSWER)));

  it('goes to api.deepseek.com with the key as a bearer token', async () => {
    await generateDeepSeek(base);
    const { url, init } = sent();
    expect(url).toBe('https://api.deepseek.com/chat/completions');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer test-key'
    );
  });

  it('switches thinking mode off (it is on by default)', async () => {
    await generateDeepSeek(base);
    expect(sent().body.thinking).toEqual({ type: 'disabled' });
  });

  it('caps the output with max_tokens, not max_completion_tokens', async () => {
    await generateDeepSeek(base);
    expect(sent().body.max_tokens).toBe(MAX_OUTPUT_TOKENS);
    expect(sent().body).not.toHaveProperty('max_completion_tokens');
    fetchMock.mockClear();
    await generateDeepSeek({ ...base, maxTokens: 4096 });
    expect(sent().body.max_tokens).toBe(4096);
  });

  it('sends the model, the system prompt first, then the turns', async () => {
    await generateDeepSeek(base);
    expect(sent().body.model).toBe('deepseek-flash');
    expect(sent().body.messages).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'hi' },
    ]);
  });
});

describe('the DeepSeek answer', () => {
  it('returns the text and the usage', async () => {
    fetchMock.mockResolvedValue(ok(ANSWER));
    expect(await generateDeepSeek(base)).toEqual({
      text: 'Hello!',
      usage: { promptTokens: 120, completionTokens: 8, totalTokens: 128 },
      truncated: false,
    });
  });

  it('never returns the chain of thought', async () => {
    fetchMock.mockResolvedValue(
      ok({
        choices: [
          {
            message: { content: 'Yes.', reasoning_content: 'secret plan' },
            finish_reason: 'stop',
          },
        ],
      })
    );
    expect((await generateDeepSeek(base)).text).toBe('Yes.');
  });

  it('only a chain of thought is an empty response', async () => {
    fetchMock.mockResolvedValue(
      ok({
        choices: [{ message: { content: '', reasoning_content: 'thinking' } }],
        usage: { prompt_tokens: 5, completion_tokens: 50 },
      })
    );
    await expect(generateDeepSeek(base)).rejects.toMatchObject({
      code: 'empty_response',
      message: 'DeepSeek returned an empty response.',
      usage: { promptTokens: 5, completionTokens: 50, totalTokens: 55 },
    });
  });

  it.each(['length', 'insufficient_system_resource', 'aborted'])(
    'finish_reason %s is a cut-off answer',
    async (reason) => {
      fetchMock.mockResolvedValue(
        ok({
          choices: [{ message: { content: 'half' }, finish_reason: reason }],
        })
      );
      expect((await generateDeepSeek(base)).truncated).toBe(true);
    }
  );
});

describe('DeepSeek errors', () => {
  it('402 Insufficient Balance is the account, like an out-of-quota 429', async () => {
    fetchMock.mockResolvedValue(failed(402, 'Insufficient Balance'));
    const err = await generateDeepSeek(base).catch((e) => e);
    expect(err).toMatchObject({
      code: 'rate_limited',
      status: 502,
      upstreamStatus: 402,
      message: 'DeepSeek account has no balance left',
    });
    expect(err.adminMessage).toContain('Insufficient Balance');
  });

  it('429 is a rate limit', async () => {
    fetchMock.mockResolvedValue(failed(429, 'Rate Limit Reached'));
    await expect(generateDeepSeek(base)).rejects.toMatchObject({
      code: 'rate_limited',
      message: 'DeepSeek rate limit reached',
    });
  });

  it('401 is an invalid key', async () => {
    fetchMock.mockResolvedValue(failed(401, 'Authentication Fails'));
    await expect(generateDeepSeek(base)).rejects.toMatchObject({
      code: 'invalid_key',
      status: 401,
      message: 'DeepSeek rejected the API key',
    });
  });

  it('a 503 is a provider error', async () => {
    fetchMock.mockResolvedValue(failed(503, 'Server Overloaded'));
    await expect(generateDeepSeek(base)).rejects.toMatchObject({
      code: 'provider_error',
      upstreamStatus: 503,
    });
  });

  it('a slow answer times out on the given budget', async () => {
    fetchMock.mockRejectedValue(
      new DOMException('The operation timed out.', 'TimeoutError')
    );
    await expect(generateDeepSeek(base)).rejects.toMatchObject({
      code: 'timeout',
      status: 504,
    });
    const { init } = sent();
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});
