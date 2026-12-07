/**
 * One model call for an analysis (calls, migration 402; agent reviews,
 * 403): the workspace's own key through the AI transfer rule
 * (`generateReply`, purpose 'chat_assist'), one usage row whatever
 * happens. Server-only.
 */
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { generateReply } from '@/lib/ai/generate';
import type { AiConfig, ChatMessage } from '@/lib/ai/types';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';

export async function runAnalysisModel(
  config: AiConfig,
  systemPrompt: string,
  messages: ChatMessage[],
  accountId: string
): Promise<string> {
  const usageArgs = {
    accountId,
    conversationId: null,
    mode: 'chat_assist' as const,
    provider: config.provider,
    model: config.model,
  };
  const { text, usage } = await generateReply({
    config,
    systemPrompt,
    messages,
    purpose: 'chat_assist',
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
