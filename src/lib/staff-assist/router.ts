/**
 * The staff assistant's way through 019a's safety layer: the inbox
 * panel's guarded router (`createChatAssistRouter`) with the staff
 * assistant's registry. Same guard, rate limits, loop guard and
 * confirmation gate; every call supervised. The eight READs run without a
 * confirmation; the one WRITE (`add_contact_note`) is held for the
 * person and written only after their Save; a name the registry does not
 * hold has no handler and is denied UNKNOWN_TOOL by the guard, audited,
 * with no pending action.
 */
import { randomUUID } from 'node:crypto';

import type { SupabaseClient } from '@supabase/supabase-js';

import type { AssistContext } from '@/lib/assist/guard';
import type { AutonomyMode } from '@/lib/assist/registry';
import type { ToolHandler } from '@/lib/assist/router';
import {
  createChatAssistRouter,
  type ChatAssistRouter,
} from '@/lib/chat-assist/router';

import { staffAssistRegistry } from './tools';

export const STAFF_ASSIST_MODE: AutonomyMode = 'supervised';

/** One request's assistant context: always supervised. */
export function staffAssistContext(args: {
  userId: string;
  accountId: string;
  runId?: string;
}): AssistContext {
  return Object.freeze({
    runId: args.runId ?? `staff-assist:${randomUUID()}`,
    userId: args.userId,
    workspaceId: args.accountId,
    mode: STAFF_ASSIST_MODE,
  });
}

export function createStaffAssistRouter(
  admin: SupabaseClient,
  handlers: Readonly<Record<string, ToolHandler>>,
  deps: Parameters<typeof createChatAssistRouter>[2] = {}
): ChatAssistRouter {
  return createChatAssistRouter(admin, handlers, deps, staffAssistRegistry());
}
