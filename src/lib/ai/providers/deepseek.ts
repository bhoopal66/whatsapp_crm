import type { ProviderResult } from '../types';
import { MAX_OUTPUT_TOKENS } from '../defaults';
import {
  callChatCompletions,
  type ChatCompletionsEndpoint,
} from './openai-compatible';
import type { ProviderArgs } from './shared';

/**
 * DeepSeek (390): the Chat Completions format at its own URL
 * (api-docs.deepseek.com, read 2026-12-04). Two differences matter:
 *
 *  - Thinking mode is ON unless switched off, and a reply, draft,
 *    translation or judgment has to fit a 60 s budget and a 1024-token
 *    cap, so every call sends `thinking: { type: 'disabled' }`
 *    (api-docs.deepseek.com/guides/thinking_mode). Its chain of thought
 *    (`reasoning_content`) is never read.
 *  - The output cap is `max_tokens`, not `max_completion_tokens`.
 *
 * DeepSeek processes and stores data in China: the transfer register
 * records these calls as destination 'deepseek', never 'openai'. It has
 * no embeddings endpoint; the knowledge base keeps the OpenAI
 * embeddings key.
 */
const DEEPSEEK: ChatCompletionsEndpoint = {
  name: 'DeepSeek',
  url: 'https://api.deepseek.com/chat/completions',
  extraBody: ({ maxTokens }) => ({
    max_tokens: maxTokens ?? MAX_OUTPUT_TOKENS,
    thinking: { type: 'disabled' },
  }),
  // DeepSeek answers 402 "Insufficient Balance" when the account is empty.
  noBalanceOn402: true,
};

export function generateDeepSeek(args: ProviderArgs): Promise<ProviderResult> {
  return callChatCompletions(DEEPSEEK, args);
}
