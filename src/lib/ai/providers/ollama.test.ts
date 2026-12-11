import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_OUTPUT_TOKENS } from '../defaults';
import { usageMicros } from '../model-prices';
import { generateOllama, ollamaChatUrl } from './ollama';
import type { ProviderArgs } from './shared';

// Ollama (414): the server's own OLLAMA_BASE_URL, through the
// OpenAI-compatible endpoint. The account's key is never sent there; an
// optional OLLAMA_API_KEY is. No real server: fetch is mocked.

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('OLLAMA_BASE_URL', 'http://ollama:11434');
  vi.stubEnv('OLLAMA_API_KEY', '');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const base: ProviderArgs = {
  // What a stored key would be: never sent to Ollama.
  apiKey: 'sk-should-not-leave',
  model: 'gemma4:9b',
  systemPrompt: 'Be brief.',
  messages: [{ role: 'user', content: 'hi' }],
  timeoutMs: 1000,
};

function ok(json: unknown): Response {
  return { ok: true, status: 200, json: async () => json } as Response;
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
  choices: [{ message: { content: 'Hello!' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 },
};

describe('ollamaChatUrl', () => {
  it.each([
    ['http://ollama:11434', 'http://ollama:11434/v1/chat/completions'],
    ['http://ollama:11434/', 'http://ollama:11434/v1/chat/completions'],
    ['http://10.0.0.5:11434/v1', 'http://10.0.0.5:11434/v1/chat/completions'],
    ['https://gpu.example.com/', 'https://gpu.example.com/v1/chat/completions'],
  ])('%s → %s', (base, url) => {
    expect(ollamaChatUrl(base)).toBe(url);
  });

  it.each(['', '   ', 'not a url', 'ftp://ollama:21', 'file:///etc'])(
    'no usable URL for %j',
    (base) => {
      expect(ollamaChatUrl(base)).toBeNull();
    }
  );
});

describe('the Ollama request', () => {
  beforeEach(() => fetchMock.mockResolvedValue(ok(ANSWER)));

  it('goes to the server set in OLLAMA_BASE_URL', async () => {
    await generateOllama(base);
    expect(sent().url).toBe('http://ollama:11434/v1/chat/completions');
  });

  it('never sends the account key; no token means no Authorization header', async () => {
    await generateOllama(base);
    const headers = sent().init.headers as Record<string, string>;
    expect(headers).not.toHaveProperty('Authorization');
    expect(JSON.stringify(sent().init)).not.toContain('sk-should-not-leave');
  });

  it("sends the server's OLLAMA_API_KEY when one is set", async () => {
    vi.stubEnv('OLLAMA_API_KEY', 'proxy-token');
    await generateOllama(base);
    expect((sent().init.headers as Record<string, string>).Authorization).toBe(
      'Bearer proxy-token'
    );
  });

  it('sends the model, the turns and the output cap', async () => {
    await generateOllama(base);
    expect(sent().body).toMatchObject({
      model: 'gemma4:9b',
      max_tokens: MAX_OUTPUT_TOKENS,
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'hi' },
      ],
    });
  });
});

describe('the Ollama answer', () => {
  it('returns the text and the usage, at no cost', async () => {
    fetchMock.mockResolvedValue(ok(ANSWER));
    const result = await generateOllama(base);
    expect(result).toEqual({
      text: 'Hello!',
      usage: {
        promptTokens: 30,
        completionTokens: 4,
        totalTokens: 34,
        costMicros: 0,
      },
      truncated: false,
    });
    expect(usageMicros('gemma4:9b', result.usage!)).toBe(0);
  });
});

describe('Ollama not set up', () => {
  it('without OLLAMA_BASE_URL nothing is sent and the admin is told what to set', async () => {
    vi.stubEnv('OLLAMA_BASE_URL', '');
    const err = await generateOllama(base).catch((e) => e);
    expect(err).toMatchObject({ code: 'not_configured', status: 503 });
    expect(err.adminMessage).toContain('OLLAMA_BASE_URL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an unreachable server is a network error', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(generateOllama(base)).rejects.toMatchObject({
      name: 'AiError',
    });
  });
});
