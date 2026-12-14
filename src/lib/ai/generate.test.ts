import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateReply, parseGeneration } from './generate';
import { AiError, type AiConfig } from './types';

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyCampaignOnly: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    escalationKeywords: [],
    retrievalMinScore: null,
    strictGrounding: false,
    handoffMessage: null,
    modelSmall: null,
    modelLarge: null,
    modelRouting: false,
    pauseOnAgentReply: true,
    autoResumeMinutes: null,
    guardrailRetry: true,
    replyOnAllNumbers: false,
    answerMode: 'generate',
    approvedMinScore: 0.8,
    sensitiveDataReply: null,
    ownerDraftMinutes: null,
    ...overrides,
  };
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response;
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

describe('parseGeneration', () => {
  it('returns text with no handoff', () => {
    expect(parseGeneration('Hello there')).toEqual({
      text: 'Hello there',
      handoff: false,
      usage: null,
    });
  });

  it('detects + strips the handoff sentinel', () => {
    expect(parseGeneration('[[HANDOFF]]')).toEqual({
      text: '',
      handoff: true,
      usage: null,
    });
    expect(parseGeneration('Let me get a human [[HANDOFF]]')).toEqual({
      text: 'Let me get a human',
      handoff: true,
      usage: null,
    });
  });

  it('passes usage straight through', () => {
    const usage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
    expect(parseGeneration('Hi', usage)).toEqual({
      text: 'Hi',
      handoff: false,
      usage,
    });
  });
});

describe('generateReply — OpenAI', () => {
  it('calls the chat completions endpoint and returns the reply', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        choices: [{ message: { content: 'Sure — happy to help!' } }],
        usage: { prompt_tokens: 42, completion_tokens: 8, total_tokens: 50 },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await generateReply({
      config: config({ provider: 'openai' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    });

    expect(res).toEqual({
      text: 'Sure — happy to help!',
      handoff: false,
      usage: { promptTokens: 42, completionTokens: 8, totalTokens: 50 },
    });
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain('api.openai.com');
    expect(opts.headers.Authorization).toBe('Bearer sk-test');
  });

  it('maps a 401 to an invalid_key AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          errResponse(401, { error: { message: 'Incorrect API key' } })
        )
    );

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 });
  });

  it('throws on an empty completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          okResponse({ choices: [{ message: { content: '' } }] })
        )
    );
    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Hi' }],
      })
    ).rejects.toBeInstanceOf(AiError);
  });
});

describe('generateReply — Anthropic', () => {
  it('calls the messages endpoint with the version header and parses text blocks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        content: [{ type: 'text', text: 'Hi there!' }],
        usage: { input_tokens: 30, output_tokens: 6 },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await generateReply({
      config: config({ provider: 'anthropic', apiKey: 'sk-ant-x' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hello' }],
    });

    // Anthropic reports input/output only — total is summed by normalizeUsage.
    expect(res).toEqual({
      text: 'Hi there!',
      handoff: false,
      usage: { promptTokens: 30, completionTokens: 6, totalTokens: 36 },
    });
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toContain('api.anthropic.com');
    expect(opts.headers['x-api-key']).toBe('sk-ant-x');
    expect(opts.headers['anthropic-version']).toBeTruthy();
  });

  it('detects handoff in the model output', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          okResponse({ content: [{ type: 'text', text: '[[HANDOFF]]' }] })
        )
    );
    const res = await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'I want to speak to a person' }],
    });
    expect(res.handoff).toBe(true);
    expect(res.text).toBe('');
  });

  it('drops a leading assistant turn so the payload starts on the customer', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        okResponse({ content: [{ type: 'text', text: 'ok' }] })
      );
    vi.stubGlobal('fetch', fetchMock);

    await generateReply({
      config: config({ provider: 'anthropic' }),
      systemPrompt: 'sys',
      messages: [
        { role: 'assistant', content: 'Welcome!' },
        { role: 'user', content: 'Hi' },
      ],
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.messages[0].role).toBe('user');
    expect(body.messages).toHaveLength(1);
  });
});

describe('generateReply — model override (tier routing)', () => {
  const ok = () =>
    vi
      .fn()
      .mockResolvedValue(
        okResponse({ choices: [{ message: { content: 'ok' } }] })
      );

  it('asks config.model when no model is given', async () => {
    const fetchMock = ok();
    vi.stubGlobal('fetch', fetchMock);
    await generateReply({
      config: config({ model: 'gpt-standard' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe(
      'gpt-standard'
    );
  });

  it('asks the given model instead of config.model', async () => {
    const fetchMock = ok();
    vi.stubGlobal('fetch', fetchMock);
    await generateReply({
      config: config({ model: 'gpt-standard' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
      model: 'gpt-small',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe('gpt-small');
  });

  it('passes a timeout override to the provider, else the default', async () => {
    vi.stubGlobal('fetch', ok());
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const args = {
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user' as const, content: 'Hi' }],
    };
    await generateReply({ ...args, timeoutMs: 12_000 });
    await generateReply(args);
    expect(timeout.mock.calls.map((c) => c[0])).toEqual([12_000, 30_000]);
    timeout.mockRestore();
  });

  it('passes an output cap to the provider', async () => {
    const fetchMock = ok();
    vi.stubGlobal('fetch', fetchMock);
    const args = {
      config: config({ provider: 'deepseek' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user' as const, content: 'Hi' }],
    };
    await generateReply({ ...args, maxTokens: 3000 });
    await generateReply(args);
    expect(
      fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).max_tokens)
    ).toEqual([3000, 1024]);
  });
});

describe('what the provider is shown', () => {
  it('masks an identifier from an earlier turn, the customer’s and ours', async () => {
    vi.mocked(fetch).mockResolvedValue(
      okResponse({ choices: [{ message: { content: 'ok' } }] })
    );
    await generateReply({
      config: config(),
      systemPrompt: 'Call us on 04 123 4567.',
      messages: [
        { role: 'user', content: 'my id 784-1990-1234567-1' },
        {
          role: 'assistant',
          content: 'Please do not send 4111 1111 1111 1111.',
        },
        { role: 'user', content: 'ok. My salary is 25000, can I apply?' },
      ],
    });
    const body = String(vi.mocked(fetch).mock.calls[0]![1]!.body);
    expect(body).not.toContain('1234567-1');
    expect(body).not.toContain('4111');
    expect(body).toContain('[EID]');
    expect(body).toContain('My salary is 25000');
    // The business's own prompt is not a chat turn.
    expect(body).toContain('04 123 4567');
  });
});

describe('a cut-off answer', () => {
  it.each([
    [
      'openai' as const,
      {
        choices: [{ message: { content: 'Half a' }, finish_reason: 'length' }],
      },
    ],
    [
      'anthropic' as const,
      {
        content: [{ type: 'text', text: 'Half a' }],
        stop_reason: 'max_tokens',
      },
    ],
  ])('%s: throws truncated, never half a reply', async (provider, body) => {
    vi.mocked(fetch).mockResolvedValue(okResponse(body));
    const err = await generateReply({
      config: config({ provider }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Hi' }],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiError);
    expect(err).toMatchObject({ code: 'truncated', status: 502 });
  });
});
