import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  askTogether,
  checkTogetherKey,
  togetherOrigin,
  transcribeWithTogether,
} from './together';

const KEY = 'tgp_v1_not_a_real_key_0000';
const OPTS = { timeoutMs: 5_000 };
const audio = new Blob([new Uint8Array(64)], { type: 'audio/wav' });

/** A Together that answers the given responses in turn. */
function together(...answers: (Response | Error)[]) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    const a = answers[Math.min(sent.length, answers.length) - 1];
    if (a instanceof Error) throw a;
    return a;
  }) as unknown as typeof fetch;
  return { sent, fetcher };
}
const json = (body: unknown, status = 200) => Response.json(body, { status });

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('togetherOrigin', () => {
  it('is Together, or a stand-in on this machine', () => {
    expect(togetherOrigin({})).toBe('https://api.together.ai');
    expect(togetherOrigin({ TOGETHER_API_URL: 'http://127.0.0.1:8099' })).toBe(
      'http://127.0.0.1:8099'
    );
    for (const url of [
      'https://evil.example.com',
      'http://127.0.0.1.evil.example.com:80',
      'http://127.0.0.1:80@evil.example.com',
      'http://localhost',
      'http://10.0.0.5:8080',
    ])
      expect(togetherOrigin({ TOGETHER_API_URL: url })).toBe(
        'https://api.together.ai'
      );
  });
});

describe('checkTogetherKey', () => {
  it('lists the models with the key', async () => {
    const t = together(json([]));
    await expect(
      checkTogetherKey(KEY, { ...OPTS, fetcher: t.fetcher })
    ).resolves.toEqual({ ok: true, value: true });
    expect(t.sent[0].url).toBe('https://api.together.ai/v1/models');
    expect(t.sent[0].init.headers).toMatchObject({
      authorization: `Bearer ${KEY}`,
    });
    expect(t.sent[0].init.redirect).toBe('error');
  });
});

describe('transcribeWithTogether', () => {
  it('asks for the language and the speakers, under a neutral file name', async () => {
    const t = together(
      json({
        text: 'Hello. Yes.',
        language: 'english',
        duration: 12,
        speaker_segments: [
          { speaker_id: 'A', start: 0, end: 1, text: 'Hello.' },
          { speaker_id: 'B', start: 1, end: 2, text: 'Yes.' },
        ],
      })
    );
    const got = await transcribeWithTogether(KEY, audio, {
      ...OPTS,
      fetcher: t.fetcher,
    });
    expect(got).toMatchObject({
      ok: true,
      value: { language: 'en', seconds: 12, speakers: 2 },
    });
    expect(t.sent[0].url).toBe(
      'https://api.together.ai/v1/audio/transcriptions'
    );
    const form = [...(t.sent[0].init.body as FormData).entries()];
    expect(form.map(([k, v]) => [k, v instanceof Blob ? 'file' : v])).toEqual([
      ['model', 'openai/whisper-large-v3'],
      ['language', 'auto'],
      ['response_format', 'verbose_json'],
      ['timestamp_granularities', 'segment'],
      ['diarize', 'true'],
      ['min_speakers', '2'],
      ['max_speakers', '2'],
      ['file', 'file'],
    ]);
    expect((form.at(-1)![1] as File).name).toBe('call.wav');
  });

  it.each([
    [400, 'rejected'],
    [401, 'key_refused'],
    [402, 'no_credit'],
    [403, 'not_allowed'],
    [404, 'model_missing'],
    [413, 'too_large'],
    [422, 'rejected'],
    [429, 'rate_limited'],
    [500, 'unavailable'],
    [503, 'unavailable'],
  ])('reads %i as %s', async (status, code) => {
    const t = together(json({ error: { message: 'x' } }, status));
    await expect(
      transcribeWithTogether(KEY, audio, { ...OPTS, fetcher: t.fetcher })
    ).resolves.toMatchObject({ ok: false, code });
  });

  it('logs the status and never the key or what the answer says', async () => {
    const t = together(
      json(
        {
          error: {
            message: 'secret words of the call',
            code: 'invalid_request',
          },
        },
        400
      ),
      json({ error: { message: 'x', code: 'Secret words of the call' } }, 400)
    );
    await transcribeWithTogether(KEY, audio, { ...OPTS, fetcher: t.fetcher });
    await transcribeWithTogether(KEY, audio, { ...OPTS, fetcher: t.fetcher });
    const said = JSON.stringify(logged.mock.calls);
    expect(said).toContain('invalid_request');
    expect(said).toContain('400');
    expect(said.toLowerCase()).not.toContain('secret');
    expect(said).not.toContain(KEY);
  });

  it('tells a time-out, a lost line and a restart apart', async () => {
    const timeout = Object.assign(new Error('x'), { name: 'TimeoutError' });
    for (const [err, code] of [
      [timeout, 'timeout'],
      [new TypeError('fetch failed'), 'unreachable'],
    ] as const)
      await expect(
        transcribeWithTogether(KEY, audio, {
          ...OPTS,
          fetcher: together(err).fetcher,
        })
      ).resolves.toEqual({ ok: false, code });
    await expect(
      transcribeWithTogether(KEY, audio, {
        ...OPTS,
        signal: AbortSignal.abort(),
        fetcher: together(new TypeError('x')).fetcher,
      })
    ).resolves.toEqual({ ok: false, code: 'stopped' });
  });

  it('does not take an answer without a text for a silent call', async () => {
    for (const answer of [
      json({}),
      json([]),
      new Response('<html>', { status: 200 }),
    ])
      await expect(
        transcribeWithTogether(KEY, audio, {
          ...OPTS,
          fetcher: together(answer).fetcher,
        })
      ).resolves.toEqual({ ok: false, code: 'bad_answer' });
  });
});

describe('askTogether', () => {
  const answer = (content: unknown) =>
    json({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 1500, completion_tokens: 600 },
    });
  const ask = (t: { fetcher: typeof fetch }) =>
    askTogether(KEY, 'system', [{ role: 'user', content: 'text' }], {
      ...OPTS,
      fetcher: t.fetcher,
    });

  it('asks for JSON without thinking aloud and counts the tokens', async () => {
    const t = together(answer('{"a":1}'));
    await expect(ask(t)).resolves.toEqual({
      ok: true,
      value: { text: '{"a":1}', promptTokens: 1500, completionTokens: 600 },
    });
    expect(JSON.parse(String(t.sent[0].init.body))).toEqual({
      model: 'deepseek-ai/DeepSeek-V4.1-Flash',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'text' },
      ],
      max_tokens: 4000,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      reasoning: { enabled: false },
    });
  });

  it('asks once more without the options a model refuses', async () => {
    const t = together(json({ error: {} }, 400), answer('{}'));
    await expect(ask(t)).resolves.toMatchObject({ ok: true });
    const second = JSON.parse(String(t.sent[1].init.body));
    expect(second).not.toHaveProperty('response_format');
    expect(second).not.toHaveProperty('reasoning');
    expect(t.sent).toHaveLength(2);
  });

  it('names a withdrawn model at once, also under 400', async () => {
    const t = together(
      json({ error: { code: 'model_not_available' } }, 400),
      answer('{}')
    );
    await expect(ask(t)).resolves.toEqual({ ok: false, code: 'model_missing' });
    expect(t.sent).toHaveLength(1);
  });

  it('does not repeat any other refusal', async () => {
    const t = together(json({ error: {} }, 402), answer('{}'));
    await expect(ask(t)).resolves.toMatchObject({
      ok: false,
      code: 'no_credit',
    });
    expect(t.sent).toHaveLength(1);
  });

  it('hands on an empty answer with its tokens: it was billed', async () => {
    await expect(ask(together(answer(null)))).resolves.toEqual({
      ok: true,
      value: { text: '', promptTokens: 1500, completionTokens: 600 },
    });
    await expect(ask(together(json({})))).resolves.toEqual({
      ok: true,
      value: { text: '', promptTokens: 0, completionTokens: 0 },
    });
  });
});
