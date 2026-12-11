import { describe, expect, it, vi } from 'vitest';

import type { AiConfig } from '@/lib/ai/types';
import type { assertAiTransfer } from '@/lib/privacy/ai-transfer';

import {
  VISION_PROMPT,
  VISION_PURPOSE,
  parseVisionAnswer,
  visionRead,
  visionPayloadSize,
  visionRequest,
} from './vision';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff]);

const config = (provider: AiConfig['provider']): AiConfig =>
  ({
    accountId: 'acc',
    provider,
    model: 'some-model',
    apiKey: 'sk-test',
  }) as AiConfig;

/** No cap set: nothing reserved, nothing recorded. */
const noCap = () => ({
  rpc: vi.fn(async () => ({
    data: [{ daily_ai_spend_micros: null }],
    error: null,
  })),
});

describe('visionRequest', () => {
  it('sends the picture as an image block to each provider', () => {
    const a = visionRequest('anthropic', 'm', JPEG);
    expect(a.url).toContain('api.anthropic.com');
    expect(JSON.stringify(a.body)).toContain('"media_type":"image/jpeg"');
    const o = visionRequest('openai', 'm', JPEG);
    expect(o.url).toContain('api.openai.com');
    expect(JSON.stringify(o.body)).toContain('data:image/jpeg;base64,/9j/');
  });
});

describe('parseVisionAnswer', () => {
  it('reads the text and usage of each provider', () => {
    expect(
      parseVisionAnswer('anthropic', {
        content: [{ type: 'text', text: ' ID 784 ' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      })
    ).toEqual({
      text: 'ID 784',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    expect(
      parseVisionAnswer('openai', {
        choices: [{ message: { content: 'line' } }],
      })
    ).toEqual({ text: 'line', usage: null });
    expect(parseVisionAnswer('openai', null)).toEqual({
      text: '',
      usage: null,
    });
  });
});

describe('visionRead', () => {
  const prepare = vi.fn(async () => JPEG);

  it('needs a key', async () => {
    expect(await visionRead(null, JPEG, { prepare })).toEqual({
      ok: false,
      reason: 'no_key',
    });
  });

  it('refuses a provider that reads no pictures before anything leaves', async () => {
    const transfer = vi.fn<typeof assertAiTransfer>(async () => {});
    const f = vi.fn<typeof fetch>();
    expect(
      await visionRead(config('deepseek'), JPEG, {
        prepare,
        transfer,
        fetch: f,
        spendDb: noCap,
      })
    ).toEqual({ ok: false, reason: 'unsupported_provider' });
    // Neither the DeepSeek key nor the picture goes to OpenAI.
    expect(transfer).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
  });

  it.each(['openrouter', 'ollama'] as const)(
    'refuses %s (no picture reading here), even with no key',
    async (provider) => {
      const transfer = vi.fn<typeof assertAiTransfer>(async () => {});
      const f = vi.fn<typeof fetch>();
      expect(
        await visionRead({ ...config(provider), apiKey: '' }, JPEG, {
          prepare,
          transfer,
          fetch: f,
          spendDb: noCap,
        })
      ).toEqual({ ok: false, reason: 'unsupported_provider' });
      expect(transfer).not.toHaveBeenCalled();
      expect(f).not.toHaveBeenCalled();
    }
  );

  it('asks the transfer register first, and stops when it refuses', async () => {
    const transfer = vi.fn<typeof assertAiTransfer>(async () => {
      throw new Error('refused');
    });
    const f = vi.fn<typeof fetch>();
    expect(
      await visionRead(config('openai'), JPEG, {
        prepare,
        transfer,
        fetch: f,
        spendDb: noCap,
      })
    ).toEqual({ ok: false, reason: 'transfer_refused' });
    expect(transfer.mock.calls[0]![1]).toBe(VISION_PURPOSE);
    // The real size sent: the picture as base64 plus the prompt.
    expect(transfer.mock.calls[0]![3]).toBe(visionPayloadSize(JPEG));
    expect(visionPayloadSize(new Uint8Array(300))).toBe(
      400 + VISION_PROMPT.length
    );
    expect(f).not.toHaveBeenCalled();
  });

  it('returns the transcribed text', async () => {
    const f = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ content: [{ type: 'text', text: 'PASSPORT' }] }),
          { status: 200 }
        )
    );
    const r = await visionRead(config('anthropic'), JPEG, {
      prepare,
      transfer: vi.fn(async () => {}),
      fetch: f,
      spendDb: noCap,
    });
    expect(r).toEqual({ ok: true, text: 'PASSPORT' });
    expect(
      (f.mock.calls[0]![1]!.headers as Record<string, string>)['x-api-key']
    ).toBe('sk-test');
  });

  it('maps a provider error and an empty answer', async () => {
    const deps = {
      prepare,
      transfer: vi.fn(async () => {}),
      spendDb: noCap,
    };
    expect(
      await visionRead(config('openai'), JPEG, {
        ...deps,
        fetch: vi.fn<typeof fetch>(
          async () => new Response('x', { status: 500 })
        ),
      })
    ).toEqual({ ok: false, reason: 'provider_error' });
    expect(
      await visionRead(config('openai'), JPEG, {
        ...deps,
        fetch: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({ choices: [{ message: { content: '' } }] })
            )
        ),
      })
    ).toEqual({ ok: false, reason: 'empty' });
  });

  it('refuses a picture it cannot prepare', async () => {
    expect(
      await visionRead(config('openai'), JPEG, { prepare: async () => null })
    ).toEqual({ ok: false, reason: 'not_an_image' });
  });
});
