import { AiError, type ProviderResult } from '../types';
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared';

// ============================================================
// The Chat Completions wire format, shared by OpenAI and DeepSeek
// (which speaks the same format at its own URL, 390). Each adapter
// names its endpoint and the request fields that differ.
// ============================================================

export interface ChatCompletionsEndpoint {
  /** The provider's name in error messages. */
  name: string;
  url: string;
  /** Request fields beyond `model` and `messages`: the output cap
   *  (whose field name differs) and any mode switch. */
  extraBody: (args: ProviderArgs) => Record<string, unknown>;
  /** A 402 means the account has no balance (see providerHttpError). */
  noBalanceOn402?: boolean;
}

interface ChatCompletionsResponse {
  choices?: {
    // DeepSeek's chain of thought arrives in `reasoning_content`, beside
    // the answer. It is never read, so it can never reach a customer.
    message?: { content?: string | null; reasoning_content?: string | null };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

/**
 * Finish reasons that mean the answer was cut off. `length` and
 * `content_filter` are OpenAI's; DeepSeek adds
 * `insufficient_system_resource` and `aborted`, both a generation it
 * stopped part way.
 */
const CUT_OFF = new Set([
  'length',
  'content_filter',
  'insufficient_system_resource',
  'aborted',
]);

/**
 * One Chat Completions call with the caller's own key. Returns the raw
 * assistant text + token usage (handoff parsing happens in
 * `generateReply`).
 */
export async function callChatCompletions(
  endpoint: ChatCompletionsEndpoint,
  args: ProviderArgs
): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args;

  let res: Response;
  try {
    res = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          ...mergeConsecutive(messages),
        ],
        ...endpoint.extraBody(args),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw toNetworkError(err);
  }

  if (!res.ok) {
    throw await providerHttpError(endpoint.name, res, {
      noBalanceOn402: endpoint.noBalanceOn402,
    });
  }

  const data = (await res
    .json()
    .catch(() => null)) as ChatCompletionsResponse | null;
  const choice = data?.choices?.[0];
  const text = choice?.message?.content;
  const usage = normalizeUsage({
    prompt: data?.usage?.prompt_tokens,
    completion: data?.usage?.completion_tokens,
    total: data?.usage?.total_tokens,
  });
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new AiError(`${endpoint.name} returned an empty response.`, {
      code: 'empty_response',
      usage,
    });
  }
  return {
    text,
    usage,
    truncated: CUT_OFF.has(choice?.finish_reason ?? ''),
  };
}
