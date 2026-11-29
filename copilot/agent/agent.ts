import { defineAgent } from 'eve';
import { anthropic } from 'eve/models/anthropic';

/**
 * Taamul Connect Copilot, on Anthropic directly (ANTHROPIC_API_KEY), so a
 * self-hosted deployment needs no Vercel AI Gateway. COPILOT_MODEL picks
 * a native Anthropic model id; unset, Eve's default Claude model.
 */
export default defineAgent({
  model: anthropic(process.env.COPILOT_MODEL || undefined),
  // Stated, so neither the build nor compaction asks the AI Gateway for
  // model metadata (a self-hosted deployment may not reach it).
  modelContextWindowTokens: 200_000,
  // No bash, files, web fetch/search or sub-agents: the Copilot only
  // reads the CRM through its connection. With them, text in a
  // customer's message could steer a shell that holds the API key and
  // the token secret in its environment (docs/copilot.md).
  defaultTools: false,
});
