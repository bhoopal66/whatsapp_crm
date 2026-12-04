import { AiError, type AiConfig, type EmbeddingsProvider } from './types';
import { aiRequestTimeoutMs } from './defaults';
import { providerHttpError, toNetworkError } from './providers/shared';

// ============================================================
// Embeddings (OpenAI-compatible).
//
// Used for the knowledge base's optional semantic-search path: embed
// each chunk at ingest, and embed the query at retrieval. Anthropic and
// DeepSeek have no embeddings endpoint, so this is always OpenAI's
// text-embedding-3-small — on an OpenAI key, or (395) on an OpenRouter
// key that routes the same model to OpenAI or Azure only. 1536 dims
// match the `vector(1536)` column in migration 030, so vectors from
// either route are comparable.
// ============================================================

const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings';
export const OPENROUTER_EMBEDDINGS_URL =
  'https://openrouter.ai/api/v1/embeddings';

export const EMBEDDING_MODEL = 'text-embedding-3-small';
export const EMBEDDING_DIMENSIONS = 1536;
/** The same model on OpenRouter, held to the providers that run OpenAI's
 *  own weights (`provider.only`), so its vectors match OpenAI's. */
export const OPENROUTER_EMBEDDING_MODEL = `openai/${EMBEDDING_MODEL}`;
export const OPENROUTER_EMBEDDING_PROVIDERS = ['openai', 'azure'] as const;

/** An embeddings key and whose it is. The pair travels together so a
 *  key is only ever sent to the service it was entered for. */
export interface EmbeddingsCredential {
  provider: EmbeddingsProvider;
  apiKey: string;
}

/** The config's embeddings key with its provider, or null without one.
 *  A config without the 395 field is an OpenAI key (the column's
 *  default). */
export function embeddingsCredential(
  config: Pick<AiConfig, 'embeddingsApiKey' | 'embeddingsProvider'>
): EmbeddingsCredential | null {
  if (!config.embeddingsApiKey) return null;
  return {
    provider: config.embeddingsProvider ?? 'openai',
    apiKey: config.embeddingsApiKey,
  };
}

/** OpenRouter keys are `sk-or-…`. */
export function looksLikeOpenRouterKey(key: string): boolean {
  return key.trim().startsWith('sk-or-');
}

/**
 * Why `key` must not go to `provider`, or null. An OpenRouter key is
 * never sent to OpenAI and anything else never to OpenRouter: a key
 * reaches only the company that issued it, even when a stored provider
 * and key disagree.
 */
export function embeddingsKeyMismatch(
  provider: EmbeddingsProvider,
  key: string
): string | null {
  if (provider === 'openai' && looksLikeOpenRouterKey(key))
    return 'This is an OpenRouter key (sk-or-…); choose OpenRouter as the embeddings provider.';
  if (provider === 'openrouter' && !looksLikeOpenRouterKey(key))
    return 'An OpenRouter key starts with sk-or-; paste the key from openrouter.ai/keys.';
  return null;
}

const EMBEDDINGS_LABEL: Record<EmbeddingsProvider, string> = {
  openai: 'OpenAI embeddings',
  openrouter: 'OpenRouter embeddings',
};

function embeddingsRequest(
  provider: EmbeddingsProvider,
  batch: string[]
): { url: string; body: Record<string, unknown> } {
  switch (provider) {
    case 'openai':
      return {
        url: OPENAI_EMBEDDINGS_URL,
        body: { model: EMBEDDING_MODEL, input: batch },
      };
    case 'openrouter':
      return {
        url: OPENROUTER_EMBEDDINGS_URL,
        body: {
          model: OPENROUTER_EMBEDDING_MODEL,
          input: batch,
          dimensions: EMBEDDING_DIMENSIONS,
          encoding_format: 'float',
          provider: { only: [...OPENROUTER_EMBEDDING_PROVIDERS] },
        },
      };
    default: {
      const never: never = provider;
      throw new AiError(`Unknown embeddings provider ${String(never)}.`, {
        code: 'embeddings_provider',
        status: 400,
      });
    }
  }
}

// OpenAI accepts an array input; keep batches modest so a big re-index
// stays under request-size limits and partial failures are cheap.
const BATCH_SIZE = 96;

/** With a deadline, no batch starts with less than this left. */
export const EMBED_BATCH_MIN_MS = 2_000;

/** embedTexts stopped before a batch because its deadline was too close.
 *  A caller with a time box (the knowledge-gap recompute) degrades on
 *  it; nothing past the deadline was started. */
export class EmbeddingsDeadlineError extends AiError {
  constructor() {
    super('Embeddings stopped: the deadline is too close for another batch.', {
      code: 'embeddings_deadline',
    });
    this.name = 'EmbeddingsDeadlineError';
  }
}

interface EmbeddingResponse {
  data?: { embedding?: number[]; index?: number }[];
}

/** Format a vector for a pgvector column / RPC param: `[0.1,0.2,...]`.
 *  PostgREST casts this text literal to `vector`; a raw JS array does
 *  not cast reliably. */
export function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(',')}]`;
}

/**
 * Embed a list of strings, preserving input order. Batched; throws
 * `AiError` on provider/network failure so callers can decide whether
 * to degrade (retrieval) or surface (ingest).
 *
 * `deadlineAt` (epoch ms) time-boxes the whole call: no batch starts
 * with less than EMBED_BATCH_MIN_MS left (`EmbeddingsDeadlineError`),
 * and each batch's timeout is cut to what remains. Without it every
 * batch gets the usual request timeout.
 */
export async function embedTexts(
  credential: EmbeddingsCredential,
  inputs: string[],
  opts: { deadlineAt?: number } = {}
): Promise<number[][]> {
  if (inputs.length === 0) return [];
  const { provider, apiKey } = credential;
  const mismatch = embeddingsKeyMismatch(provider, apiKey);
  if (mismatch)
    throw new AiError(mismatch, {
      code: 'embeddings_key_mismatch',
      status: 400,
    });
  const timeoutMs = aiRequestTimeoutMs();
  const out: number[][] = [];

  for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
    const batch = inputs.slice(start, start + BATCH_SIZE);
    let batchTimeoutMs = timeoutMs;
    if (opts.deadlineAt !== undefined) {
      const remaining = opts.deadlineAt - Date.now();
      if (remaining < EMBED_BATCH_MIN_MS) throw new EmbeddingsDeadlineError();
      batchTimeoutMs = Math.min(timeoutMs, remaining);
    }

    const request = embeddingsRequest(provider, batch);
    let res: Response;
    try {
      res = await fetch(request.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(batchTimeoutMs),
      });
    } catch (err) {
      throw toNetworkError(err);
    }

    if (!res.ok) {
      throw await providerHttpError(EMBEDDINGS_LABEL[provider], res);
    }

    const data = (await res
      .json()
      .catch(() => null)) as EmbeddingResponse | null;
    const rows = data?.data;
    if (!rows || rows.length !== batch.length) {
      throw new AiError('Embeddings response was malformed.', {
        code: 'embeddings_malformed',
      });
    }

    // Sort by index so order matches the input batch regardless of how
    // the provider returns them. Require a real numeric index — defaulting
    // a missing one to 0 would silently misalign chunks with their
    // vectors (chunk N gets chunk M's embedding), so fail loud instead.
    if (rows.some((r) => typeof r.index !== 'number')) {
      throw new AiError('Embeddings response was missing result indices.', {
        code: 'embeddings_malformed',
      });
    }
    const ordered = [...rows].sort((a, b) => a.index! - b.index!);
    for (const r of ordered) {
      if (!Array.isArray(r.embedding)) {
        throw new AiError('Embeddings response missing a vector.', {
          code: 'embeddings_malformed',
        });
      }
      out.push(r.embedding);
    }
  }

  return out;
}
