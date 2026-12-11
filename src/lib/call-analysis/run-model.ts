/**
 * One model call for an analysis (calls, migration 402; agent reviews,
 * 403 and 413): the workspace's own key through the AI transfer rule
 * (`generateReply`), one usage row whatever happens. Server-only.
 *
 * `use` is both the purpose in the transfer register and the usage mode:
 * 'chat_assist' when a person asked for it, 'call_review' for the
 * automatic reviews.
 */
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { aiRequestTimeoutMs } from '@/lib/ai/defaults';
import { generateReply } from '@/lib/ai/generate';
import type { AiConfig, ChatMessage } from '@/lib/ai/types';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';

/**
 * A full report (seven lists and the coaching) runs to some 2,000 tokens.
 * The default cap and timeout are a chat reply's (1,024 tokens, 30 s):
 * under them a long call's report was cut off and refused.
 */
export const ANALYSIS_MAX_TOKENS = 3000;
const ANALYSIS_TIMEOUT_MS = 55_000;

export async function runAnalysisModel(
  config: AiConfig,
  systemPrompt: string,
  messages: ChatMessage[],
  accountId: string,
  opts: { use?: 'chat_assist' | 'call_review'; timeoutMs?: number } = {}
): Promise<string> {
  const use = opts.use ?? 'chat_assist';
  const usageArgs = {
    accountId,
    conversationId: null,
    mode: use,
    provider: config.provider,
    model: config.model,
  };
  const { text, usage } = await generateReply({
    config,
    systemPrompt,
    messages,
    purpose: use,
    maxTokens: ANALYSIS_MAX_TOKENS,
    timeoutMs:
      opts.timeoutMs ?? Math.max(aiRequestTimeoutMs(), ANALYSIS_TIMEOUT_MS),
  }).catch(async (err) => {
    await logFailedAiUsage(supabaseAdmin, err, usageArgs);
    throw err;
  });
  try {
    void logAiUsage(supabaseAdmin(), { ...usageArgs, usage });
  } catch (logErr) {
    console.error('[call-analysis] usage log skipped:', logErr);
  }
  return text;
}
