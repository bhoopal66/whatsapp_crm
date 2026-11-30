/**
 * The call Assistant's way through 019a's safety layer: the inbox
 * panel's guarded router with the call registry. Same guard, rate
 * limits, loop guard and confirmation gate; every call supervised, so a
 * task is held for the person and created only once they confirmed it,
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

import type { PlannedCallTask } from './plan';
import {
  CALL_ASSIST_MODE,
  callAssistRegistry,
  type CallAssistWriteTool,
  type CallTaskArgs,
} from './tools';

export function callAssistContext(args: {
  userId: string;
  accountId: string;
  runId?: string;
}): AssistContext {
  return Object.freeze({
    runId: args.runId ?? `call-assist:${randomUUID()}`,
    userId: args.userId,
    workspaceId: args.accountId,
    mode: CALL_ASSIST_MODE,
  });
}

export function createCallAssistRouter(
  admin: SupabaseClient,
  handlers: Readonly<Record<string, ToolHandler>>,
  deps: Parameters<typeof createChatAssistRouter>[2] = {}
): ChatAssistRouter {
  return createChatAssistRouter(admin, handlers, deps, callAssistRegistry());
}

export type CallTaskCard =
  | {
      status: 'pending';
      pendingId: string;
      /** For the person's own confirm / dismiss click only. */
      nonce: string;
      tool: CallAssistWriteTool;
      args: CallTaskArgs;
      why: string;
    }
  | {
      status: 'unavailable';
      reason: string;
      tool: CallAssistWriteTool;
      args: CallTaskArgs;
      why: string;
    };

/** Hold every planned task for the person; NOTHING runs. */
export async function holdCallTasks(
  r: ChatAssistRouter,
  ctx: AssistContext,
  planned: readonly PlannedCallTask[]
): Promise<CallTaskCard[]> {
  if (ctx.mode !== CALL_ASSIST_MODE)
    throw new Error('call assist: calls must run supervised');
  const cards: CallTaskCard[] = [];
  for (const p of planned) {
    const res = await r.router.execute(ctx, { tool: p.tool, args: p.args });
    if (res.status === 'needs_confirmation') {
      const nonce = r.nonces.get(res.pendingId);
      if (nonce) {
        cards.push({
          status: 'pending',
          pendingId: res.pendingId,
          nonce,
          tool: p.tool,
          args: p.args,
          why: p.why,
        });
        continue;
      }
    }
    if (res.status === 'ok')
      throw new Error('call assist: a WRITE ran without confirmation');
    cards.push({
      status: 'unavailable',
      reason: res.status === 'denied' ? res.reason : 'ERROR',
      tool: p.tool,
      args: p.args,
      why: p.why,
    });
  }
  return cards;
}

export function runConfirmedCallAction(
  r: ChatAssistRouter,
  ctx: AssistContext,
  call: { tool: CallAssistWriteTool; args: unknown; pendingId: string }
): Promise<RouterResult> {
  if (ctx.mode !== CALL_ASSIST_MODE)
    throw new Error('call assist: calls must run supervised');
  return r.router.execute(ctx, call);
}
