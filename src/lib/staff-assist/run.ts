/**
 * One staff assistant request: the person's question, answered by the
 * model with the eight read-only tools, through 019e's agent loop and
 * 019a's guarded router (rate limits, loop guard, audit; every call
 * supervised). The result carries the answer, why the run stopped and
 * which tools ran with what outcome, never their arguments or results.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { AgentModelError, runAgent } from '@/lib/assist/middleware';
import type { AgentMessage } from '@/lib/assist/middleware';
import {
  auditAfterAgent,
  supabaseAgentRunAuditSink,
} from '@/lib/assist/middleware.builtin';
import type { AiConfig } from '@/lib/ai/types';

import {
  staffAssistModel,
  type StaffAssistModelState,
  STAFF_ASSIST_BUDGET_MS,
} from './model';
import { buildStaffAssistPrompt } from './prompt';
import {
  createStaffAssistRouter,
  STAFF_ASSIST_MODE,
  staffAssistContext,
} from './router';
import { staffAssistHandlers } from './tools';

export const STAFF_ASSIST_MAX_ROUNDS = 6;
export const STAFF_ASSIST_CHANNEL = 'staff-assist';

export type StaffAssistStop = 'answer' | 'step_cap' | 'limit';
export interface StaffAssistCall {
  tool: string;
  status: 'ok' | 'error' | 'denied';
}
export interface StaffAssistTurn {
  role: 'user' | 'assistant';
  text: string;
}
export interface StaffAssistResult {
  answer: string;
  stoppedBy: StaffAssistStop;
  calls: StaffAssistCall[];
}

function callStatus(content: string): StaffAssistCall['status'] {
  try {
    const s = (JSON.parse(content) as { status?: unknown }).status;
    if (s === 'ok' || s === 'error') return s;
  } catch {
    // Not the router's JSON: reported as refused.
  }
  // 'denied', and 'needs_confirmation' (impossible for READ tools).
  return 'denied';
}

export async function runStaffAssist(args: {
  config: AiConfig;
  userId: string;
  accountId: string;
  rls: SupabaseClient;
  admin: SupabaseClient;
  message: string;
  history: StaffAssistTurn[];
  locale?: string;
}): Promise<StaffAssistResult> {
  const { userId, accountId, admin } = args;
  const ctx = staffAssistContext({ userId, accountId });
  const handlers = staffAssistHandlers({
    userId,
    accountId,
    rls: args.rls,
    admin,
  });
  const { router } = createStaffAssistRouter(admin, handlers);
  const messages: AgentMessage[] = [
    ...args.history.map((t) => ({ role: t.role, content: t.text })),
    { role: 'user', content: args.message },
  ];
  const state: StaffAssistModelState = { stop: null };
  const model = staffAssistModel({
    config: args.config,
    accountId,
    admin,
    systemPrompt: buildStaffAssistPrompt(args.locale),
    maxRounds: STAFF_ASSIST_MAX_ROUNDS,
    priorAssistantTurns: args.history.filter((t) => t.role === 'assistant')
      .length,
    deadlineAt: Date.now() + STAFF_ASSIST_BUDGET_MS,
    state,
  });

  let result;
  try {
    result = await runAgent(
      { model, router, maxRounds: STAFF_ASSIST_MAX_ROUNDS },
      [auditAfterAgent(supabaseAgentRunAuditSink(admin))],
      {
        runId: ctx.runId,
        userId,
        workspaceId: accountId,
        channel: STAFF_ASSIST_CHANNEL,
        mode: STAFF_ASSIST_MODE,
        messages,
      }
    );
  } catch (err) {
    // The provider's AiError (spend cap, transfer refused, …) unchanged.
    if (err instanceof AgentModelError && err.cause !== undefined)
      throw err.cause;
    throw err;
  }

  const calls = result.messages
    .slice(messages.length)
    .filter((m) => m.role === 'tool')
    .map((m) => ({ tool: m.name ?? '', status: callStatus(m.content) }));
  return {
    answer: result.text,
    stoppedBy: state.stop ?? 'answer',
    calls,
  };
}
