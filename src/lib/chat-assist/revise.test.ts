// Edit before Confirm: a held proposal is replaced, never changed in
// place. Only the caller's own pending proposal, still pending, of the
// same tool, and differing only in an editable field, is denied and
// re-held under a fresh nonce; nothing runs.
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { RateLimiter } from '@/lib/assist/rate';
import type { ToolHandler } from '@/lib/assist/router';
import {
  FakeDb,
  NONCE,
  PENDING,
  requestOk,
  type Answer,
} from '@/lib/assist/test-fakes';

import {
  EDIT_RUN_MARK,
  editRunId,
  onlyEditableChanged,
  reviseHeld,
} from './revise';
import { chatAssistContext, createChatAssistRouter } from './router';
import { AGENT_EDIT_RUN_MARK, isEditRun } from '@/lib/reports/agent-activity';

const USER = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CHAT = '44444444-4444-4444-8444-444444444444';
const NEW_ID = '66666666-6666-4666-8666-666666666666';
const NEW_NONCE = '0123456789abcdef0123';

const before = { conversationId: CHAT, body: 'Call the customer back' };
const after = { conversationId: CHAT, body: 'Call back on Sunday at 10' };

function setup(script: Record<string, Answer | Answer[]>) {
  const db = new FakeDb(script);
  const handler = vi.fn<ToolHandler>(async () => ({ ran: true }));
  const rate = {
    check: async () => ({ allowed: true }),
  } as unknown as RateLimiter;
  const assist = createChatAssistRouter(
    db as unknown as SupabaseClient,
    { chat_add_note: handler, chat_create_task: handler },
    { rate }
  );
  const ctx = chatAssistContext({
    userId: USER,
    accountId: ACCOUNT,
    runId: editRunId('chat-assist'),
  });
  return { db, handler, assist, ctx };
}

const pending = (over: Record<string, unknown> = {}) => ({
  user_id: USER,
  account_id: ACCOUNT,
  tool: 'chat_add_note',
  args: before,
  status: 'pending',
  ...over,
});

describe('edit before confirm', () => {
  it('allows only the editable field to change', () => {
    expect(onlyEditableChanged('chat_add_note', before, after)).toBe(true);
    expect(onlyEditableChanged('chat_add_note', before, before)).toBe(false);
    expect(
      onlyEditableChanged('chat_add_note', before, {
        ...after,
        conversationId: '55555555-5555-4555-8555-555555555555',
      })
    ).toBe(false);
    expect(
      onlyEditableChanged(
        'chat_create_task',
        { conversationId: CHAT, title: 'a', dueAt: null },
        { conversationId: CHAT, title: 'b', dueAt: '2026-12-01T10:00:00.000Z' }
      )
    ).toBe(false);
    expect(
      onlyEditableChanged('chat_assign', { userId: 'a' }, { userId: 'b' })
    ).toBe(false);
    expect(editRunId('case-assist')).toContain(`case-assist${EDIT_RUN_MARK}`);
    // Agent activity recognises an edit run by the same mark.
    expect(AGENT_EDIT_RUN_MARK).toBe(EDIT_RUN_MARK);
    expect(isEditRun(editRunId('chat-assist'))).toBe(true);
    expect(isEditRun('chat-assist:abc')).toBe(false);
  });

  it('denies the old proposal and holds the edited one; nothing runs', async () => {
    const { db, handler, assist, ctx } = setup({
      assist_pending_confirm: { data: true },
      assist_pending_request: requestOk(NEW_ID, NEW_NONCE),
    });
    db.pendingRow = pending();
    const out = await reviseHeld(db as unknown as SupabaseClient, assist, ctx, {
      pendingId: PENDING,
      nonce: NONCE,
      tool: 'chat_add_note',
      args: after,
    });
    expect(out).toEqual({ ok: true, pendingId: NEW_ID, nonce: NEW_NONCE });
    expect(db.rpcCalls('assist_pending_confirm')[0]).toMatchObject({
      p_id: PENDING,
      p_user: USER,
      p_account: ACCOUNT,
      p_nonce: NONCE,
      p_decision: 'denied',
    });
    expect(db.rpcCalls('assist_pending_request')[0]).toMatchObject({
      p_tool: 'chat_add_note',
      p_args: after,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses another person's, a settled, or a changed-tool proposal untouched", async () => {
    for (const [row, code] of [
      [
        pending({ user_id: '99999999-9999-4999-8999-999999999999' }),
        'NOT_FOUND',
      ],
      [pending({ status: 'confirmed' }), 'NOT_PENDING'],
      [pending({ tool: 'chat_create_task' }), 'not_editable'],
      [null, 'NOT_FOUND'],
    ] as const) {
      const { db, assist, ctx, handler } = setup({});
      db.pendingRow = row as Record<string, unknown> | null;
      const out = await reviseHeld(
        db as unknown as SupabaseClient,
        assist,
        ctx,
        {
          pendingId: PENDING,
          nonce: NONCE,
          tool: 'chat_add_note',
          args: after,
        }
      );
      expect(out).toMatchObject({ ok: false, code });
      expect(db.rpcCalls('assist_pending_confirm')).toEqual([]);
      expect(db.rpcCalls('assist_pending_request')).toEqual([]);
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it('a tool with nothing editable is refused before any read', async () => {
    const { db, assist, ctx } = setup({});
    const out = await reviseHeld(db as unknown as SupabaseClient, assist, ctx, {
      pendingId: PENDING,
      nonce: NONCE,
      tool: 'chat_assign',
      args: {},
    });
    expect(out).toMatchObject({ ok: false, code: 'not_editable' });
    expect(db.calls).toEqual([]);
  });

  it('a wrong nonce holds nothing new', async () => {
    const { db, assist, ctx } = setup({
      assist_pending_confirm: { data: false },
    });
    db.pendingRow = {
      ...pending(),
      id: PENDING,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    const out = await reviseHeld(db as unknown as SupabaseClient, assist, ctx, {
      pendingId: PENDING,
      nonce: NONCE,
      tool: 'chat_add_note',
      args: after,
    });
    expect(out).toMatchObject({ ok: false });
    expect(db.rpcCalls('assist_pending_request')).toEqual([]);
  });
});
