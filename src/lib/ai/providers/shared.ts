import {
  AiError,
  type AiUsage,
  type ChatMessage,
  type ProviderResult,
} from '../types';

// ============================================================
// Bits shared by the OpenAI + Anthropic adapters.
// ============================================================

export interface ProviderArgs {
  apiKey: string;
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  timeoutMs: number;
  /** Output token cap. Defaults to `MAX_OUTPUT_TOKENS`; translation asks
   *  for more, because Arabic output is token-heavy. */
  maxTokens?: number;
}

/**
 * Coerce a provider's usage block into our normalized `AiUsage`, tolerant
 * of missing/partial fields (providers differ and older API versions may
 * omit counts). Returns null when there's nothing usable, so logging can
 * distinguish "no usage reported" from "zero tokens". `total` falls back
 * to prompt + completion when the provider doesn't send it (Anthropic).
 */
export function normalizeUsage(raw: {
  prompt?: unknown;
  completion?: unknown;
  total?: unknown;
}): AiUsage | null {
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  const promptTokens = num(raw.prompt);
  const completionTokens = num(raw.completion);
  const total = num(raw.total);
  const totalTokens = total > 0 ? total : promptTokens + completionTokens;
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return null;
  }
  return { promptTokens, completionTokens, totalTokens };
}

/**
 * Refuse an answer the provider cut off. Half a sentence must not reach
 * a customer or an agent as if it were whole, and a hand-off marker at
 * the end of it is lost with the rest. Every direct caller of an adapter
 * runs its result through this.
 */
export function assertComplete(result: ProviderResult): void {
  if (!result.truncated) return;
  throw new AiError(
    'The AI stopped before finishing its answer, so it was not used. Please try again.',
    { code: 'truncated', status: 502, usage: result.usage }
  );
}

/** Map a fetch rejection (timeout / DNS / offline) to a typed AiError. */
export function toNetworkError(err: unknown): AiError {
  if (err instanceof DOMException && err.name === 'TimeoutError') {
    return new AiError('The AI provider took too long to respond.', {
      code: 'timeout',
      status: 504,
    });
  }
  // Never the error's own text: for a key with a line break it quotes the
  // whole Authorization header.
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return new AiError('Could not reach the AI provider.', {
    code: 'network_error',
    status: 502,
    detail: typeof cause === 'string' ? cause.slice(0, 40) : null,
  });
}

export interface ProviderHttpErrorOptions {
  /** The provider answers 402 when its account has no balance left
   *  (DeepSeek's "Insufficient Balance"). Only then is a 402 the
   *  account's quota; for any other provider it stays a provider error,
   *  so their retry rules are unchanged. */
  noBalanceOn402?: boolean;
}

/** Build a typed AiError from a non-2xx provider response, pulling the
 *  provider's own error message out of the JSON body when present. */
export async function providerHttpError(
  provider: string,
  res: Response,
  options: ProviderHttpErrorOptions = {}
): Promise<AiError> {
  let detail = '';
  try {
    const body = (await res.json()) as {
      error?: { message?: string } | string;
    };
    detail =
      typeof body?.error === 'string'
        ? body.error
        : (body?.error?.message ?? '');
  } catch {
    // Non-JSON error body — fall back to the status line.
  }

  const { status } = res;
  // DeepSeek's 402 "Insufficient Balance" takes the code OpenAI's
  // out-of-quota 429 already gets: the key's account, not the model, so
  // no other model is tried. Only for a provider that opts in.
  const noBalance = options.noBalanceOn402 === true && status === 402;
  const code =
    status === 401 || status === 403
      ? 'invalid_key'
      : status === 429 || noBalance
        ? 'rate_limited'
        : 'provider_error';
  const base =
    code === 'invalid_key'
      ? `${provider} rejected the API key`
      : noBalance
        ? `${provider} account has no balance left`
        : code === 'rate_limited'
          ? `${provider} rate limit reached`
          : status >= 500
            ? `${provider} is not answering right now. Try again in a minute.`
            : `${provider} did not accept the request.`;

  return new AiError(base, {
    code,
    detail: typeof detail === 'string' ? detail.slice(0, 500) : null,
    // Surface an auth failure as 401 so the settings "Test key" button
    // can show "invalid key"; everything else is an upstream 502.
    status: code === 'invalid_key' ? 401 : 502,
    upstreamStatus: status,
  });
}

/**
 * Collapse consecutive same-role turns into one (joined with blank
 * lines). Anthropic requires strictly alternating roles; merging is
 * also harmless for OpenAI and keeps the transcript compact.
 */
export function mergeConsecutive(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      last.content = `${last.content}\n\n${m.content}`;
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}
