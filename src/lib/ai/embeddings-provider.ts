import type { EmbeddingsProvider } from './types';

const EMBEDDINGS_KEY_PROMPT: Record<EmbeddingsProvider, string> = {
  openai: 'Enter an OpenAI embeddings key',
  openrouter: 'Enter an OpenRouter embeddings key',
};

/**
 * The embeddings key's version of `storedKeyProviderRefusal` (390): a
 * stored embeddings key is only ever sent to the provider it was entered
 * for, so a save or test that names the other embeddings provider and
 * brings no new key is refused before the stored key is decrypted.
 * `storedProvider` null/undefined is a row from before 395, whose key is
 * OpenAI's (the column's default). Null = the stored key may be used.
 */
export function storedEmbeddingsKeyRefusal(
  requested: EmbeddingsProvider,
  storedProvider: string | null | undefined
): string | null {
  if ((storedProvider ?? 'openai') === requested) return null;
  return EMBEDDINGS_KEY_PROMPT[requested];
}
