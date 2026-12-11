/**
 * The staff assistant's `ModelCall` for `runAgent`: one `generateReply`
 * per round (masking, the AI transfer register and the daily spend cap
 * all live behind it), its spend logged as 'staff_assist'.
 *
 * Three exits do not come from the model's own answer, and each is
 * recorded on `state.stop` so the run can say why it ended:
 *   - limit: the latest tool results hold a guard denial that means
 *     "stop calling tools" (the run's call cap, a rate limit, rate or
 *     audit state unavailable, the circuit breaker). The provider is not
 *     called again; a fixed text answers.
 *   - step_cap: on the last round the model is told to answer without
 *     tools; if it still asks for tools they are dropped and a fixed
 *     text answers.
 *   - step_cap, out of time: the question has `STAFF_ASSIST_BUDGET_MS`.
 *     The endpoint's `maxDuration` is 60 s and a tunnelled install's
 *     proxy gives up at 100 s, while six rounds at the 30 s provider
 *     timeout would take three minutes. So each call is clipped to the
 *     time left, the round becomes the last (answer from what you have)
 *     once less than `FINAL_ROUND_RESERVE_MS` is left, and below
 *     `MIN_CALL_MS` no call is started: a fixed text answers.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { AgentMessage, ModelCall } from '@/lib/assist/middleware';
import { aiRequestTimeoutMs } from '@/lib/ai/defaults';
import { generateReply } from '@/lib/ai/generate';
import type { AiConfig } from '@/lib/ai/types';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';

import { FINAL_ROUND_SUFFIX } from './prompt';
import { parseStaffTurn, toChatMessages } from './protocol';

export const STAFF_ASSIST_MAX_TOKENS = 1024;

/** One question's time, from the run's start (see the header). */
export const STAFF_ASSIST_BUDGET_MS = 50_000;
/** Less than this left: the round is the last, answered without tools. */
export const FINAL_ROUND_RESERVE_MS = 20_000;
/** Less than this left: no provider call is started. */
export const MIN_CALL_MS = 5_000;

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
export const TIME_ANSWER =
  'I ran out of time before I could finish. Try a narrower question.';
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
  /** When the question's time runs out (epoch ms). */
  deadlineAt: number;
  state: StaffAssistModelState;
  now?: () => number;
}): ModelCall {
  const { config, admin, state } = args;
  const now = args.now ?? Date.now;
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
    const left = args.deadlineAt - now();
    if (left < MIN_CALL_MS) {
      state.stop = 'step_cap';
      return { text: TIME_ANSWER, toolCalls: [] };
    }
    const last = round >= args.maxRounds || left < FINAL_ROUND_RESERVE_MS;
    const { text, usage } = await generateReply({
      config,
      systemPrompt: last
        ? args.systemPrompt + FINAL_ROUND_SUFFIX
        : args.systemPrompt,
      messages: toChatMessages(messages),
      purpose: 'staff_assist',
      maxTokens: STAFF_ASSIST_MAX_TOKENS,
      timeoutMs: Math.min(aiRequestTimeoutMs(), left),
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
    // The call used up the time: the next round would start no call, so
    // what these tools found could never be used. End without running them.
    if (args.deadlineAt - now() < MIN_CALL_MS) {
      state.stop = 'step_cap';
      return { text: TIME_ANSWER, toolCalls: [] };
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
