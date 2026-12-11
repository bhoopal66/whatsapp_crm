// The staff assistant's calls through 019a's guarded router. The real
// AssistGuard, ConfirmationGate and LoopGuard run on lib/assist's fake
// supabase client; only the rate limiter is a stub. The point: every
// registered tool is a READ that runs directly, and a tool the staff
// assistant does not register (a write, a send) never runs and leaves
// no pending action behind.
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { RateLimiter } from '@/lib/assist/rate';
import type { ToolHandler } from '@/lib/assist/router';
import { FakeDb } from '@/lib/assist/test-fakes';

import { createStaffAssistRouter, staffAssistContext } from './router';
import { STAFF_ASSIST_TOOL_SPECS } from './tools';

const USER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const TOOLS = Object.keys(STAFF_ASSIST_TOOL_SPECS);

function setup() {
  const db = new FakeDb({});
  const handlers = Object.fromEntries(
    TOOLS.map((t) => [t, vi.fn<ToolHandler>(async () => ({ ran: t }))])
  );
  const rate = {
    check: async () => ({ allowed: true }),
  } as unknown as RateLimiter;
  const router = createStaffAssistRouter(
    db as unknown as SupabaseClient,
    handlers,
    { rate }
  ).router;
  const ctx = staffAssistContext({
    userId: USER,
    accountId: ACCOUNT,
    runId: 'run-1',
  });
  const anyRan = () =>
    Object.values(handlers).some((h) => h.mock.calls.length > 0);
  return { db, handlers, router, ctx, anyRan };
}

describe('staff assist router', () => {
  it('runs every call supervised, under its own run id', () => {
    const ctx = staffAssistContext({ userId: USER, accountId: ACCOUNT });
    expect(ctx.mode).toBe('supervised');
    expect(ctx.runId).toMatch(/^staff-assist:[0-9a-f-]{36}$/);
    expect(ctx.workspaceId).toBe(ACCOUNT);
  });

  it('registers the eight tools, every one a READ', () => {
    expect(TOOLS.sort()).toEqual([
      'get_case_status',
      'get_chat_summary',
      'get_contact',
      'list_missing_documents',
      'list_my_tasks',
      'search_contacts',
      'search_knowledge',
      'search_notes',
    ]);
    for (const spec of Object.values(STAFF_ASSIST_TOOL_SPECS))
      expect(spec.risk).toBe('READ');
  });

  it.each(TOOLS)('%s runs directly, with no pending action', async (tool) => {
    const { db, handlers, router, ctx } = setup();
    const r = await router.execute(ctx, { tool, args: {} });
    expect(r.status).toBe('ok');
    expect(handlers[tool]).toHaveBeenCalledTimes(1);
    expect(db.rpcCalls('assist_pending_request')).toEqual([]);
  });

  it('a tool it does not register never runs and leaves no pending action', async () => {
    const { db, router, ctx, anyRan } = setup();
    for (const tool of [
      'send_message',
      'chat_add_note',
      'case_move_stage',
      'delete_contact',
    ]) {
      const r = await router.execute(ctx, { tool, args: {} });
      expect(r).toEqual({ status: 'denied', reason: 'UNKNOWN_TOOL' });
    }
    expect(anyRan()).toBe(false);
    expect(db.rpcCalls('assist_pending_request')).toEqual([]);
  });
});
