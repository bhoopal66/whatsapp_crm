import { AiError, type ProviderResult } from '../types';
import { MAX_OUTPUT_TOKENS } from '../defaults';
import {
  callChatCompletions,
  type ChatCompletionsEndpoint,
} from './openai-compatible';
import type { ProviderArgs } from './shared';

/**
 * Ollama (414): the workspace's own model server, through its
 * OpenAI-compatible endpoint (`<base>/v1/chat/completions`).
 *
 * Where it is and how to reach it are the SERVER's settings, never the
 * account's: `OLLAMA_BASE_URL` (e.g. `http://ollama:11434`) and an
 * optional `OLLAMA_API_KEY` for a proxy in front of it. A URL an admin
 * could type into the settings would let the app be pointed at any
 * internal address. So the key the call carries (`args.apiKey`, an empty
 * string stored for Ollama) is ignored: a key entered for another
 * provider can never reach this server.
 *
 * No money is spent per call, so the spend cap counts it as free.
 */
export function ollamaChatUrl(
  base: string | undefined = process.env.OLLAMA_BASE_URL
): string | null {
  const trimmed = base?.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  // A base given as `.../v1` (as OpenAI clients often are) is not
  // doubled.
  return trimmed.endsWith('/v1')
    ? `${trimmed}/chat/completions`
    : `${trimmed}/v1/chat/completions`;
}

export function generateOllama(args: ProviderArgs): Promise<ProviderResult> {
  const url = ollamaChatUrl();
  if (!url) {
    return Promise.reject(
      new AiError('Ollama is not set up on this server', {
        code: 'not_configured',
        detail:
          'Set OLLAMA_BASE_URL (for example http://ollama:11434) in the server environment and restart the app.',
        status: 503,
      })
    );
  }
  const endpoint: ChatCompletionsEndpoint = {
    name: 'Ollama',
    url,
    extraBody: ({ maxTokens }) => ({
      max_tokens: maxTokens ?? MAX_OUTPUT_TOKENS,
    }),
    cost: 'free',
  };
  return callChatCompletions(endpoint, {
    ...args,
    apiKey: process.env.OLLAMA_API_KEY?.trim() ?? '',
  });
}
