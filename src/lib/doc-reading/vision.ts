/**
 * Reading a customer's picture with the workspace's own AI provider
 * (OpenAI or Anthropic, the key in Settings → AI). Used only when Jev
 * said the local reading was not readable and the workspace switched
 * "AI vision" on. Server only.
 *
 * The chat adapters (lib/ai/providers, reached only through
 * provider-call.ts) send text; this sends one picture, so it is its own
 * small client with the same two guards in front of it:
 *   - the AI transfer register (`assertAiTransfer`, purpose
 *     `doc_read_vision`, migration 224), which may refuse;
 *   - the daily AI spend cap (360): reserved before, settled after.
 * A picture cannot be masked the way text is; that is why this pass is
 * off until an admin turns it on (docs/doc-reading.md).
 *
 * Never throws: a failure is a reason code (no key, no text, no URL).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { estimateCallMicros, usageMicros } from '@/lib/ai/model-prices';
import {
  recordAiSpend,
  refundAiSpend,
  reserveAiSpend,
  type SpendRpcClient,
} from '@/lib/ai/spend-cap';
import type { AiConfig, AiUsage } from '@/lib/ai/types';
import { assertAiTransfer } from '@/lib/privacy/ai-transfer';

export const VISION_PURPOSE = 'doc_read_vision';
export const VISION_TIMEOUT_MS = 45_000;
export const VISION_MAX_TOKENS = 2000;
export const VISION_MAX_SIDE = 2000;
/** What the spend reservation counts a picture as, in prompt characters. */
export const VISION_IMAGE_CHARS = 6000;
export const VISION_TEXT_CAP = 60_000;

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

export const VISION_PROMPT = [
  'Transcribe all text in this image of a document exactly as printed, line by line.',
  'Keep Arabic text in Arabic. Keep numbers, dates and codes exactly as shown, including any machine-readable lines.',
  'Do not explain, summarise, translate or add anything. If there is no readable text, answer with nothing.',
].join(' ');

export type VisionResult =
  | { ok: true; text: string }
  | {
      ok: false;
      reason:
        | 'no_key'
        | 'unsupported_provider'
        | 'not_an_image'
        | 'transfer_refused'
        | 'spend_cap'
        | 'timeout'
        | 'provider_error'
        | 'empty';
    };

/**
 * The providers whose picture reading this file speaks. Any other (a
 * DeepSeek workspace: DeepSeek reads no pictures) is refused before
 * anything leaves: visionRequest would send it to OpenAI with that
 * provider's key.
 */
export const VISION_PROVIDERS: readonly AiConfig['provider'][] = [
  'openai',
  'anthropic',
];

export interface VisionDeps {
  fetch?: typeof fetch;
  transfer?: typeof assertAiTransfer;
  spendDb?: () => SpendRpcClient;
  prepare?: (bytes: Uint8Array) => Promise<Uint8Array | null>;
  timeoutMs?: number;
}

/** The picture as a JPEG no larger than VISION_MAX_SIDE, or null. */
export async function prepareForVision(
  bytes: Uint8Array,
  maxInputPixels = 40_000_000
): Promise<Uint8Array | null> {
  try {
    const { default: sharp } = await import('sharp');
    const out = await sharp(Buffer.from(bytes), {
      limitInputPixels: maxInputPixels,
      failOn: 'error',
    })
      .rotate()
      .resize({
        width: VISION_MAX_SIDE,
        height: VISION_MAX_SIDE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 85 })
      .toBuffer();
    return new Uint8Array(out);
  } catch {
    return null;
  }
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/** Characters sent: the picture as base64 plus the prompt. */
export function visionPayloadSize(jpeg: Uint8Array): number {
  return Math.ceil(jpeg.byteLength / 3) * 4 + VISION_PROMPT.length;
}

/** The request body for the workspace's provider. Pure. */
export function visionRequest(
  provider: AiConfig['provider'],
  model: string,
  jpeg: Uint8Array
): { url: string; body: unknown } {
  const data = base64(jpeg);
  if (provider === 'anthropic')
    return {
      url: ANTHROPIC_URL,
      body: {
        model,
        max_tokens: VISION_MAX_TOKENS,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/jpeg', data },
              },
              { type: 'text', text: VISION_PROMPT },
            ],
          },
        ],
      },
    };
  return {
    url: OPENAI_URL,
    body: {
      model,
      max_completion_tokens: VISION_MAX_TOKENS,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: VISION_PROMPT },
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${data}` },
            },
          ],
        },
      ],
    },
  };
}

/** The text and usage of a provider's answer. Pure. */
export function parseVisionAnswer(
  provider: AiConfig['provider'],
  json: unknown
): { text: string; usage: AiUsage | null } {
  const j = (json ?? {}) as Record<string, unknown>;
  const n = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  if (provider === 'anthropic') {
    const content = Array.isArray(j.content) ? j.content : [];
    const text = content
      .filter(
        (b): b is { type: string; text: string } =>
          !!b &&
          (b as { type?: unknown }).type === 'text' &&
          typeof (b as { text?: unknown }).text === 'string'
      )
      .map((b) => b.text)
      .join('')
      .trim();
    const u = (j.usage ?? {}) as Record<string, unknown>;
    const p = n(u.input_tokens);
    const c = n(u.output_tokens);
    return {
      text,
      usage:
        p || c
          ? { promptTokens: p, completionTokens: c, totalTokens: p + c }
          : null,
    };
  }
  const choices = Array.isArray(j.choices) ? j.choices : [];
  const msg = (choices[0] as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  const u = (j.usage ?? {}) as Record<string, unknown>;
  const p = n(u.prompt_tokens);
  const c = n(u.completion_tokens);
  return {
    text: typeof msg === 'string' ? msg.trim() : '',
    usage:
      p || c
        ? { promptTokens: p, completionTokens: c, totalTokens: p + c }
        : null,
  };
}

export async function visionRead(
  config: AiConfig | null,
  image: Uint8Array,
  deps: VisionDeps = {}
): Promise<VisionResult> {
  if (!config?.accountId) return { ok: false, reason: 'no_key' };
  // Before the key: Ollama's is empty by design (413), and it reads no
  // pictures here.
  if (!VISION_PROVIDERS.includes(config.provider))
    return { ok: false, reason: 'unsupported_provider' };
  if (!config.apiKey) return { ok: false, reason: 'no_key' };
  const jpeg = await (deps.prepare ?? prepareForVision)(image);
  if (!jpeg) return { ok: false, reason: 'not_an_image' };
  const model = config.model;
  try {
    // What actually leaves: the picture (base64 in the request) and the prompt.
    await (deps.transfer ?? assertAiTransfer)(
      config,
      VISION_PURPOSE,
      model,
      visionPayloadSize(jpeg)
    );
  } catch {
    return { ok: false, reason: 'transfer_refused' };
  }

  let db: SpendRpcClient;
  try {
    db = (deps.spendDb ?? (() => supabaseAdmin() as SupabaseClient))();
  } catch {
    return { ok: false, reason: 'spend_cap' };
  }
  const decision = await reserveAiSpend(
    db,
    config.accountId,
    estimateCallMicros(
      model,
      VISION_IMAGE_CHARS + VISION_PROMPT.length,
      VISION_MAX_TOKENS
    )
  ).catch(() => ({ allowed: false, reservation: null }));
  if (!decision.allowed) return { ok: false, reason: 'spend_cap' };

  const { url, body } = visionRequest(config.provider, model, jpeg);
  const headers: Record<string, string> =
    config.provider === 'anthropic'
      ? {
          'x-api-key': config.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
          'Content-Type': 'application/json',
        }
      : {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        };
  let spent = 0;
  try {
    const res = await (deps.fetch ?? fetch)(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? VISION_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: 'provider_error' };
    }
    const answer = parseVisionAnswer(
      config.provider,
      await res.json().catch(() => null)
    );
    spent = answer.usage
      ? usageMicros(model, answer.usage)
      : (decision.reservation?.micros ?? 0);
    if (!answer.text) return { ok: false, reason: 'empty' };
    return { ok: true, text: answer.text.slice(0, VISION_TEXT_CAP) };
  } catch (err) {
    const name = (err as { name?: unknown })?.name;
    return {
      ok: false,
      reason:
        name === 'TimeoutError' || name === 'AbortError'
          ? 'timeout'
          : 'provider_error',
    };
  } finally {
    if (decision.reservation) {
      await recordAiSpend(db, config.accountId, spent);
      await refundAiSpend(db, decision.reservation);
    }
  }
}
