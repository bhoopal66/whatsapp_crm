import type { ProviderResult } from '../types';
import { MAX_OUTPUT_TOKENS, OPENAI_REASONING_TOKENS } from '../defaults';
import {
  callChatCompletions,
  type ChatCompletionsEndpoint,
} from './openai-compatible';
import type { ProviderArgs } from './shared';

/**
 * OpenRouter (418): one key (sk-or-…) in front of many models, in the
 * Chat Completions format. Model ids name their maker
 * (`deepseek/deepseek-v4-flash`, `moonshotai/kimi-k2.6`).
 *
 *  - `provider.data_collection: 'deny'` routes only to hosts that do not
 *    store or train on prompts: customer chats go through this. A model
 *    no such host serves (most `:free` ones) answers an error instead of
 *    going elsewhere.
 *  - `usage.include` asks for the call's cost in USD (`usage.cost`),
 *    which the spend cap counts instead of a price table that cannot
 *    know every model.
 *  - `reasoning: { effort: 'low', exclude: true }` keeps a reasoning
 *    model's thinking short and out of the answer: a customer never sees
 *    a chain of thought. Models without reasoning ignore it; one where it
 *    is optional thinks briefly.
 *  - A reasoning model's thinking counts against `max_tokens`, and which
 *    ids reason is not known here (model ids are free text), so every
 *    call gets `OPENAI_REASONING_TOKENS` of headroom above the caller's
 *    cap, as an OpenAI reasoning model does. Without it a small cap (the
 *    HR classifier's 20) is spent thinking and the answer comes back
 *    empty or cut off. Only tokens generated are billed.
 *
 * OpenRouter is a US company and passes prompts on to the model's host,
 * which may be in another country: the transfer register records these
 * calls as destination 'openrouter'.
 */
export const OPENROUTER_CHAT_URL =
  'https://openrouter.ai/api/v1/chat/completions';

const OPENROUTER: ChatCompletionsEndpoint = {
  name: 'OpenRouter',
  url: OPENROUTER_CHAT_URL,
  extraBody: ({ maxTokens }) => ({
    max_tokens: (maxTokens ?? MAX_OUTPUT_TOKENS) + OPENAI_REASONING_TOKENS,
    provider: { data_collection: 'deny' },
    usage: { include: true },
    reasoning: { effort: 'low', exclude: true },
  }),
  // OpenRouter answers 402 when the account's credits run out.
  noBalanceOn402: true,
  cost: 'reported',
};

export function generateOpenRouter(
  args: ProviderArgs
): Promise<ProviderResult> {
  return callChatCompletions(OPENROUTER, args);
}
