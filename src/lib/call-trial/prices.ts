/**
 * What the call analysis trial costs (docs/call-trial.md). Pure and safe
 * for the browser.
 *
 * Together AI bills the speech model by the minute of audio and the chat
 * model by the token. Its answers name the audio's length and the tokens,
 * not a price, so the cost is worked out here from its published list
 * prices. The bill itself is in the workspace's Together account.
 */

/** OpenAI's model, run by Together AI. */
export const SPEECH_MODEL = 'openai/whisper-large-v3';
/** The chat model that reads the text: same key, same bill. */
export const ANALYSIS_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash';

/** The day the list prices below were read on Together's price page. */
export const PRICES_READ_ON = '2026-12-17';
export const SPEECH_USD_PER_MINUTE = 0.0015;
export const ANALYSIS_USD_PER_MILLION_IN = 0.3;
export const ANALYSIS_USD_PER_MILLION_OUT = 1.2;

/** The dirham is pegged to the dollar at this rate. */
export const AED_PER_USD = 3.6725;

const micro = (usd: number) => Math.round(usd * 1e6) / 1e6;

export function speechCostUsd(seconds: number | null): number {
  return seconds && seconds > 0
    ? micro((seconds / 60) * SPEECH_USD_PER_MINUTE)
    : 0;
}

export function analysisCostUsd(
  promptTokens: number,
  completionTokens: number
): number {
  return micro(
    (promptTokens * ANALYSIS_USD_PER_MILLION_IN +
      completionTokens * ANALYSIS_USD_PER_MILLION_OUT) /
      1e6
  );
}

export interface CostEstimate {
  speechUsd: number;
  analysisUsd: number;
  totalUsd: number;
}

/**
 * Before anything was measured, one analysis is taken as 900 tokens of
 * instructions, 400 a minute of talk and an answer of 700.
 */
const GUESS = { instructions: 900, perMinute: 400, answer: 700 } as const;

/**
 * The cost of `calls` calls with `seconds` of talk in all. Once calls
 * have been analysed their own average takes the place of the guess.
 */
export function estimateCost(
  calls: number,
  seconds: number,
  measured: { calls: number; analysisUsd: number } | null = null
): CostEstimate {
  const speechUsd = speechCostUsd(seconds);
  const analysisUsd =
    measured && measured.calls > 0
      ? micro((measured.analysisUsd / measured.calls) * calls)
      : analysisCostUsd(
          calls * GUESS.instructions + (seconds / 60) * GUESS.perMinute,
          calls * GUESS.answer
        );
  return { speechUsd, analysisUsd, totalUsd: micro(speechUsd + analysisUsd) };
}
