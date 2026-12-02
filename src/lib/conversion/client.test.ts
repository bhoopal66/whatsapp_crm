import { describe, expect, it, vi } from 'vitest';

import {
  conversionServerConfig,
  parseSidecarResult,
  RESPONSE_MAX_BYTES,
  scoreWithSidecar,
} from './client';

const CONFIG = { url: 'http://conversion.internal:8090', token: 'tok-123' };
const ARGS = {
  conversation: [{ speaker: 'customer' as const, message: 'I need a loan' }],
  openAiApiKey: 'sk-test-key',
};
const GOOD = {
  turns: [
    { turn: 1, speaker: 'customer', probability: 0.31 },
    { turn: 2, speaker: 'sales_rep', probability: 0.42 },
  ],
  final_probability: 0.42,
  model: 'deepmost-0.5.2',
  metrics: { customer_engagement: 0.7 },
};

function respond(status: number, body: unknown) {
  return vi.fn(
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
  );
}

describe('conversionServerConfig', () => {
  it('is unset unless both URL and token are set', () => {
    expect(conversionServerConfig({})).toBeNull();
    expect(
      conversionServerConfig({ CONVERSION_SERVER_URL: 'http://x:1' })
    ).toBeNull();
    expect(conversionServerConfig({ CONVERSION_SERVER_TOKEN: 't' })).toBeNull();
    expect(
      conversionServerConfig({
        CONVERSION_SERVER_URL: 'ftp://x',
        CONVERSION_SERVER_TOKEN: 't',
      })
    ).toBeNull();
    expect(
      conversionServerConfig({
        CONVERSION_SERVER_URL: ' http://x:8090/ ',
        CONVERSION_SERVER_TOKEN: ' t ',
      })
    ).toEqual({ url: 'http://x:8090', token: 't' });
  });
});

describe('scoreWithSidecar', () => {
  it('says not configured without calling anything', async () => {
    const fetchImpl = vi.fn();
    expect(await scoreWithSidecar(ARGS, { config: null, fetchImpl })).toEqual({
      ok: false,
      code: 'not_configured',
      mayHaveSpent: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts the transcript and key with the bearer token, refusing redirects', async () => {
    const fetchImpl = respond(200, GOOD);
    const out = await scoreWithSidecar(ARGS, { config: CONFIG, fetchImpl });
    expect(out).toEqual({
      ok: true,
      result: {
        turns: GOOD.turns,
        finalProbability: 0.42,
        model: 'deepmost-0.5.2',
      },
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('http://conversion.internal:8090/score');
    expect(init.redirect).toBe('error');
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer tok-123'
    );
    expect(JSON.parse(String(init.body))).toEqual({
      conversation: ARGS.conversation,
      openai_api_key: 'sk-test-key',
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('never throws: network errors and timeouts are codes', async () => {
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(
      await scoreWithSidecar(ARGS, { config: CONFIG, fetchImpl: down })
    ).toEqual({
      ok: false,
      code: 'unreachable',
      mayHaveSpent: false,
    });
    const slow = vi.fn(async () => {
      throw new DOMException('timed out', 'TimeoutError');
    });
    expect(
      await scoreWithSidecar(ARGS, { config: CONFIG, fetchImpl: slow })
    ).toEqual({
      ok: false,
      code: 'timeout',
      mayHaveSpent: true,
    });
  });

  it("passes the sidecar's code through, and whether it may have spent", async () => {
    expect(
      await scoreWithSidecar(ARGS, {
        config: CONFIG,
        fetchImpl: respond(503, { error: 'busy' }),
      })
    ).toEqual({ ok: false, code: 'busy', mayHaveSpent: false });
    expect(
      await scoreWithSidecar(ARGS, {
        config: CONFIG,
        fetchImpl: respond(502, { error: 'embedding_failed' }),
      })
    ).toEqual({ ok: false, code: 'embedding_failed', mayHaveSpent: true });
    expect(
      await scoreWithSidecar(ARGS, {
        config: CONFIG,
        fetchImpl: respond(500, '<html>'),
      })
    ).toEqual({ ok: false, code: 'http_500', mayHaveSpent: true });
    // A code that is not one of ours is not repeated.
    expect(
      await scoreWithSidecar(ARGS, {
        config: CONFIG,
        fetchImpl: respond(400, { error: 'Bad <script>' }),
      })
    ).toMatchObject({ code: 'http_400' });
  });

  it('refuses an oversized or malformed answer', async () => {
    const big = { ...GOOD, padding: 'x'.repeat(RESPONSE_MAX_BYTES) };
    expect(
      await scoreWithSidecar(ARGS, {
        config: CONFIG,
        fetchImpl: respond(200, big),
      })
    ).toMatchObject({ ok: false, code: 'bad_response' });
    expect(
      await scoreWithSidecar(ARGS, {
        config: CONFIG,
        fetchImpl: respond(200, 'nope'),
      })
    ).toMatchObject({ ok: false, code: 'bad_response' });
  });
});

describe('parseSidecarResult', () => {
  it('checks every field', () => {
    expect(parseSidecarResult(GOOD)).not.toBeNull();
    expect(parseSidecarResult({ ...GOOD, final_probability: 1.2 })).toBeNull();
    expect(parseSidecarResult({ ...GOOD, model: 'other' })).toBeNull();
    expect(parseSidecarResult({ ...GOOD, turns: [] })).toBeNull();
    expect(
      parseSidecarResult({
        ...GOOD,
        turns: [{ turn: 0, speaker: 'customer', probability: 0.1 }],
      })
    ).toBeNull();
    expect(
      parseSidecarResult({
        ...GOOD,
        turns: [{ turn: 1, speaker: 'boss', probability: 0.1 }],
      })
    ).toBeNull();
    expect(parseSidecarResult(null)).toBeNull();
  });
});
