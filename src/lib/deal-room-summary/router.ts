/**
 * The deal room summary's way through 019a's safety layer: the inbox
 * panel's guarded router (`createChatAssistRouter`) with this module's
 * own registry (one WRITE tool). Same guard, rate limits, loop guard and
 * confirmation gate as the case Assistant; every call supervised, so the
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
  DEAL_ROOM_SUMMARY_MODE,
  dealRoomSummaryRegistry,
  type DealRoomSummariseArgs,
  type DealRoomSummaryTool,
} from './tools';

export function dealRoomSummaryContext(args: {
  userId: string;
  accountId: string;
  runId?: string;
}): AssistContext {
  return Object.freeze({
    runId: args.runId ?? `deal-room-summary:${randomUUID()}`,
    userId: args.userId,
    workspaceId: args.accountId,
    mode: DEAL_ROOM_SUMMARY_MODE,
  });
}

export function createDealRoomSummaryRouter(
  admin: SupabaseClient,
  handlers: Readonly<Record<string, ToolHandler>>,
  deps: Parameters<typeof createChatAssistRouter>[2] = {}
): ChatAssistRouter {
  return createChatAssistRouter(
    admin,
    handlers,
    deps,
    dealRoomSummaryRegistry()
  );
}

/** Run the summary the person confirmed: same tool, args, pending id. */
export function runConfirmedDealRoomSummary(
  r: ChatAssistRouter,
  ctx: AssistContext,
  call: {
    tool: DealRoomSummaryTool;
    args: DealRoomSummariseArgs;
    pendingId: string;
  }
): Promise<RouterResult> {
  if (ctx.mode !== DEAL_ROOM_SUMMARY_MODE)
    throw new Error('deal room summary: calls must run supervised');
  return r.router.execute(ctx, call);
}
