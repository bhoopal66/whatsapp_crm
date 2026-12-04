import type { ProviderResult } from '../types';
import { MAX_OUTPUT_TOKENS, OPENAI_REASONING_TOKENS } from '../defaults';
import {
  callChatCompletions,
  type ChatCompletionsEndpoint,
} from './openai-compatible';
import type { ProviderArgs } from './shared';

const OPENAI: ChatCompletionsEndpoint = {
  name: 'OpenAI',
  url: 'https://api.openai.com/v1/chat/completions',
  extraBody: ({ model, maxTokens }) => ({
    max_completion_tokens:
      (maxTokens ?? MAX_OUTPUT_TOKENS) +
      (isOpenAiReasoningModel(model) ? OPENAI_REASONING_TOKENS : 0),
  }),
};

/**
 * Whether an OpenAI model id names a reasoning model, whose hidden
 * reasoning counts against `max_completion_tokens`: the o-series and
 * GPT-5 and later minor versions, not their `-chat` variants. The id is
 * free text in the settings, so an unknown one is treated as plain.
 */
export function isOpenAiReasoningModel(model: string): boolean {
  const id = model.trim().toLowerCase();
  return /^(o\d|gpt-5)(?![a-z0-9])/.test(id) && !id.includes('-chat');
}

/**
 * Call OpenAI's Chat Completions endpoint with the caller's own key.
 * Returns the raw assistant text + token usage (handoff parsing happens
 * in `generateReply`).
 */
export function generateOpenAi(args: ProviderArgs): Promise<ProviderResult> {
  return callChatCompletions(OPENAI, args);
}
