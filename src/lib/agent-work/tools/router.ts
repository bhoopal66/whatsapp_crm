/**
 * Phase 4a's queue tools' way through 019a's safety layer: the inbox
 * panel's guarded router (`createChatAssistRouter`) with this module's
 * own registry (two WRITE tools), as the deal room summary's
 * (`lib/deal-room-summary/router.ts`). Every call supervised, so the
 * WRITE is held for the person and runs only once they confirmed it,
 * unchanged, once.
 */
import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { AssistContext } from '@/lib/assist/guard';
import type { RouterResult, ToolHandler } from '@/lib/assist/router';
import {
  createChatAssistRouter,
  type ChatAssistRouter,
} from '@/lib/chat-assist/router';

import {
  AGENT_TASK_MODE,
  agentTaskRegistry,
  type AgentTaskArgs,
  type AgentTaskTool,
} from './tools';

export function agentTaskContext(args: {
  userId: string;
  accountId: string;
  runId?: string;
}): AssistContext {
  return Object.freeze({
    runId: args.runId ?? `agent-task:${randomUUID()}`,
    userId: args.userId,
    workspaceId: args.accountId,
    mode: AGENT_TASK_MODE,
  });
}

export function createAgentTaskRouter(
  admin: SupabaseClient,
  handlers: Readonly<Record<string, ToolHandler>>,
  deps: Parameters<typeof createChatAssistRouter>[2] = {}
): ChatAssistRouter {
  return createChatAssistRouter(admin, handlers, deps, agentTaskRegistry());
}

/** Run the action the person confirmed: same tool, args, pending id. */
export function runConfirmedAgentTask<T extends AgentTaskTool>(
  r: ChatAssistRouter,
  ctx: AssistContext,
  call: { tool: T; args: AgentTaskArgs[T]; pendingId: string }
): Promise<RouterResult> {
  if (ctx.mode !== AGENT_TASK_MODE)
    throw new Error('agent task: calls must run supervised');
  return r.router.execute(ctx, call);
}
