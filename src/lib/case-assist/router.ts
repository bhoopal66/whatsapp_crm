/**
 * The case Assistant's way through 019a's safety layer: the inbox
 * panel's guarded router (`createChatAssistRouter`) with the case
 * registry. Same guard, rate limits, loop guard and confirmation gate;
 * every call supervised, so a WRITE is held for the person and runs
 * only once they confirmed it, unchanged, once.
 */
import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { AssistContext } from '@/lib/assist/guard';
import type { RouterResult, ToolHandler } from '@/lib/assist/router';
import {
  createChatAssistRouter,
  type ChatAssistRouter,
} from '@/lib/chat-assist/router';

import type { CaseCardView, PlannedCaseAction } from './actions';
import {
  CASE_ASSIST_MODE,
  caseAssistRegistry,
  type CaseAssistWriteTool,
} from './tools';

export function caseAssistContext(args: {
  userId: string;
  accountId: string;
  runId?: string;
}): AssistContext {
  return Object.freeze({
    runId: args.runId ?? `case-assist:${randomUUID()}`,
    userId: args.userId,
    workspaceId: args.accountId,
    mode: CASE_ASSIST_MODE,
  });
}

export function createCaseAssistRouter(
  admin: SupabaseClient,
  handlers: Readonly<Record<string, ToolHandler>>,
  deps: Parameters<typeof createChatAssistRouter>[2] = {}
): ChatAssistRouter {
  return createChatAssistRouter(admin, handlers, deps, caseAssistRegistry());
}

/** A suggested case action as the panel shows it. */
export type CaseActionCard =
  | {
      status: 'pending';
      pendingId: string;
      /** For the person's own confirm / dismiss click only. */
      nonce: string;
      tool: CaseAssistWriteTool;
      args: unknown;
      view: CaseCardView;
      why: string;
    }
  | {
      status: 'unavailable';
      reason: string;
      tool: CaseAssistWriteTool;
      view: CaseCardView;
      why: string;
    };

/**
 * Hold every planned action for the person; NOTHING runs. An `ok`
 * (which `supervised` never gives a WRITE) would be a broken layer, so
 * it throws rather than show it.
 */
export async function holdCaseActions(
  r: ChatAssistRouter,
  ctx: AssistContext,
  planned: readonly PlannedCaseAction[]
): Promise<CaseActionCard[]> {
  if (ctx.mode !== CASE_ASSIST_MODE)
    throw new Error('case assist: calls must run supervised');
  const cards: CaseActionCard[] = [];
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
          view: p.view,
          why: p.why,
        });
        continue;
      }
    }
    if (res.status === 'ok')
      throw new Error('case assist: a WRITE ran without confirmation');
    cards.push({
      status: 'unavailable',
      reason: res.status === 'denied' ? res.reason : 'ERROR',
      tool: p.tool,
      view: p.view,
      why: p.why,
    });
  }
  return cards;
}

/** Run an action the person confirmed: same tool, args, pending id. */
export function runConfirmedCaseAction(
  r: ChatAssistRouter,
  ctx: AssistContext,
  call: { tool: CaseAssistWriteTool; args: unknown; pendingId: string }
): Promise<RouterResult> {
  if (ctx.mode !== CASE_ASSIST_MODE)
    throw new Error('case assist: calls must run supervised');
  return r.router.execute(ctx, call);
}
