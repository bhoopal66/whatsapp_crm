import type { AiUsage } from './types';

/**
 * What a chat call costs, in integer USD micros, for the daily AI spend
 * cap (`spend-cap.ts`). Prices are list prices in USD per million
 * tokens, which is the same number as micros per token.
 *
 * Anthropic's first-party list prices (as published 2026-11-03) and
 * DeepSeek's (390). A model not in the table (every OpenAI model, an
 * alias, a new release) has no known price: a call to it is counted at
 * `UNPRICED_CALL_MICROS`, so the cap still counts it, just not by size.
 */
const PRICES: Record<string, { input: number; output: number }> = {
  'claude-fable-5-2': { input: 8, output: 40 },
  'claude-mythos-5-2': { input: 8, output: 40 },
  'claude-fable-5-1': { input: 10, output: 50 },
  'claude-mythos-5-1': { input: 10, output: 50 },
  'claude-fable-5': { input: 10, output: 50 },
  'claude-opus-5-5': { input: 4, output: 20 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-haiku-4-5': { input: 1, output: 5 },
  // DeepSeek at its PEAK list price, input as a cache miss
  // (api-docs.deepseek.com/quick_start/pricing, read 2026-12-04). Off-peak
  // is half and a cache hit less again, so the cap over-counts rather
  // than under-counts.
  'deepseek-flash': { input: 0.3, output: 1.2 },
  'deepseek-v4-pro': { input: 1.32, output: 3.96 },
};

/** A call to a model with no known price: $0.001. */
export const UNPRICED_CALL_MICROS = 1_000;

/** Characters per token for the input estimate; low on purpose (Arabic
 *  and masked text run well under English's ~4). */
const CHARS_PER_TOKEN = 3;

/** The model's price, a dated snapshot id (`claude-haiku-4-5-20251001`)
 *  matching its family, and an OpenRouter id (`deepseek/deepseek-v4-pro`,
 *  418) its name after the vendor; null when unknown. */
export function modelPrice(
  model: string
): { input: number; output: number } | null {
  const name = model.slice(model.lastIndexOf('/') + 1);
  return PRICES[name.replace(/-\d{8}$/, '')] ?? null;
}

/** What to reserve before a call: the prompt's estimated input plus the
 *  whole output cap. */
export function estimateCallMicros(
  model: string,
  promptChars: number,
  maxOutputTokens: number
): number {
  const price = modelPrice(model);
  if (!price) return UNPRICED_CALL_MICROS;
  const inputTokens = Math.ceil(promptChars / CHARS_PER_TOKEN);
  return Math.ceil(inputTokens * price.input + maxOutputTokens * price.output);
}

/** The dearest input and output prices in the table. */
const DEAREST_PRICE = Object.values(PRICES).reduce(
  (max, p) => ({
    input: Math.max(max.input, p.input),
    output: Math.max(max.output, p.output),
  }),
  { input: 0, output: 0 }
);

/** What to reserve before an OpenRouter call (418). Most of its models
 *  are not in the table, and the $0.001 floor let a burst of calls pass a
 *  nearly spent cap and only then settle at the cost OpenRouter reports.
 *  So a model the table does not know is held at the dearest price here:
 *  the cap holds before the call, and the call settles at its reported
 *  cost. */
export function estimateOpenRouterCallMicros(
  model: string,
  promptChars: number,
  maxOutputTokens: number
): number {
  const price = modelPrice(model) ?? DEAREST_PRICE;
  const inputTokens = Math.ceil(promptChars / CHARS_PER_TOKEN);
  return Math.ceil(inputTokens * price.input + maxOutputTokens * price.output);
}

/** What a finished call cost, from the provider's own usage: the cost
 *  it reported (OpenRouter, Ollama; 418) when it did, else the price
 *  table. */
export function usageMicros(model: string, usage: AiUsage): number {
  if (usage.costMicros !== undefined) return usage.costMicros;
  const price = modelPrice(model);
  if (!price) return UNPRICED_CALL_MICROS;
  return Math.ceil(
    usage.promptTokens * price.input + usage.completionTokens * price.output
  );
}
