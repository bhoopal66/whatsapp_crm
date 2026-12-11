/**
 * The staff assistant's `ModelCall` for `runAgent`: one `generateReply`
 * per round (masking, the AI transfer register and the daily spend cap
 * all live behind it), its spend logged as 'staff_assist'.
 *
 * Two exits do not come from the model's own answer, and each is
 * recorded on `state.stop` so the run can say why it ended:
 *   - limit: the latest tool results hold a guard denial that means
 *     "stop calling tools" (the run's call cap, a rate limit, rate or
 *     audit state unavailable, the circuit breaker). The provider is not
 *     called again; a fixed text answers.
 *   - step_cap: on the last round the model is told to answer without
 *     tools; if it still asks for tools they are dropped and a fixed
 *     text answers.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { AgentMessage, ModelCall } from '@/lib/assist/middleware';
import { generateReply } from '@/lib/ai/generate';
import type { AiConfig } from '@/lib/ai/types';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';

import { FINAL_ROUND_SUFFIX } from './prompt';
import { parseStaffTurn, toChatMessages } from './protocol';

export const STAFF_ASSIST_MAX_TOKENS = 1024;

/** Guard denials that mean "stop calling tools", not "try something else". */
export const STOP_REASONS: ReadonlySet<string> = new Set([
  'CALL_CAP',
  'RATE_LIMITED',
  'RATE_STATE_UNAVAILABLE',
  'AUDIT_UNAVAILABLE',
  'CIRCUIT_OPEN',
]);

export const LIMIT_ANSWER =
  'I have to stop here: the assistant hit a safety limit. Try again in a minute, or ask a narrower question.';
export const STEP_CAP_ANSWER =
  'I could not finish within the step limit. Try a narrower question.';
const EMPTY_ANSWER = 'I could not produce an answer. Try asking again.';

export interface StaffAssistModelState {
  stop: 'step_cap' | 'limit' | null;
}

/** True when a tool message is a guard denial with a stopping reason. */
function isStopDenial(m: AgentMessage): boolean {
  if (m.role !== 'tool') return false;
  try {
    const r = JSON.parse(m.content) as { status?: unknown; reason?: unknown };
    return (
      r.status === 'denied' &&
      typeof r.reason === 'string' &&
      STOP_REASONS.has(r.reason)
    );
  } catch {
    return false;
  }
}

export function staffAssistModel(args: {
  config: AiConfig;
  accountId: string;
  admin: SupabaseClient;
  systemPrompt: string;
  maxRounds: number;
  /** Assistant turns in the history the run starts with, so they are
   *  not counted as rounds of this run. */
  priorAssistantTurns: number;
  state: StaffAssistModelState;
}): ModelCall {
  const { config, admin, state } = args;
  const usageArgs = {
    accountId: args.accountId,
    conversationId: null,
    mode: 'staff_assist' as const,
    provider: config.provider,
    model: config.model,
  };
  return async ({ messages }) => {
    const round =
      messages.filter((m) => m.role === 'assistant').length -
      args.priorAssistantTurns +
      1;
    const lastAssistant = messages.findLastIndex((m) => m.role === 'assistant');
    if (messages.slice(lastAssistant + 1).some(isStopDenial)) {
      state.stop = 'limit';
      return { text: LIMIT_ANSWER, toolCalls: [] };
    }
    const last = round >= args.maxRounds;
    const { text, usage } = await generateReply({
      config,
      systemPrompt: last
        ? args.systemPrompt + FINAL_ROUND_SUFFIX
        : args.systemPrompt,
      messages: toChatMessages(messages),
      purpose: 'staff_assist',
      maxTokens: STAFF_ASSIST_MAX_TOKENS,
    }).catch(async (err) => {
      await logFailedAiUsage(() => admin, err, usageArgs);
      throw err;
    });
    try {
      void logAiUsage(admin, { ...usageArgs, usage });
    } catch (logErr) {
      console.error('[staff-assist] usage log skipped:', logErr);
    }

    const turn = parseStaffTurn(text);
    if (turn.kind === 'answer')
      return { text: turn.text || EMPTY_ANSWER, toolCalls: [] };
    if (last) {
      state.stop = 'step_cap';
      return { text: STEP_CAP_ANSWER, toolCalls: [] };
    }
    return {
      // The assistant turn the model sees next round: its own calls.
      text: JSON.stringify({ tool_calls: turn.calls }),
      toolCalls: turn.calls.map((c, i) => ({
        id: `r${round}-${i + 1}`,
        tool: c.tool,
        args: c.args,
      })),
    };
  };
}
