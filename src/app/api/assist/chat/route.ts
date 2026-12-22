// ============================================================
// POST /api/assist/chat — the staff assistant (module 019, read-only).
//
// Body: { message: string, history?: [{ role: 'user'|'assistant', text }] }
// Returns: { answer, stoppedBy, calls: [{ tool, status }] }
//
// The model gets READ tools that run as the caller (their RLS client;
// cases through case_inbox with them as actor) and one WRITE tool,
// add_contact_note. The run is SUPERVISED: a write never runs on the
// model's say-so. The call is parked as a pending action and this route
// answers `pending: { id, prompt }`; the person confirms through
// POST /api/assist/pending/[id] (their own session mints the human
// origin), then calls this route again with { resume: { pendingId } },
// which runs exactly the confirmed call once. Nothing is sent or
// exported. Spend is logged as ai_usage_log mode 'assistant' (migration
// 258; best effort). Resume calls no model.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import {
  assertSalesAccess,
  requireRole,
  type AccountContext,
  toErrorResponse,
} from '@/lib/auth/account';
import { loadAiConfig } from '@/lib/ai/config';
import { logAiUsage } from '@/lib/ai/usage';
import { AiError } from '@/lib/ai/types';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { assertAiTransfer, promptSize } from '@/lib/privacy/ai-transfer';
import { AssistGuard } from '@/lib/assist/guard';
import { ConfirmationGate } from '@/lib/assist/confirm';
import { LoopGuard } from '@/lib/assist/loop';
import { RateLimiter } from '@/lib/assist/rate';
import { createModelToolRouter } from '@/lib/assist/router';
import { createToolModel } from '@/lib/assist/model';
import type { Turn } from '@/lib/assist/model';
import { ASSISTANT_SYSTEM_PROMPT } from '@/lib/assist/prompt';
import { QUESTION_MAX_CHARS, runAssistant } from '@/lib/assist/run';
import {
  assistantToolRegistry,
  createAssistantToolHandlers,
} from '@/lib/assist/tools';
import { READ_TOOL_DEFS, WRITE_TOOL_DEFS } from '@/lib/assist/tools/defs';
import { staffMemoryDeps } from '@/lib/memory/server';

const HISTORY_MAX_TURNS = 10;

function parseHistory(raw: unknown): Turn[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > HISTORY_MAX_TURNS) return null;
  const out: Turn[] = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object') return null;
    const { role, text } = t as Record<string, unknown>;
    if (
      (role !== 'user' && role !== 'assistant') ||
      typeof text !== 'string' ||
      text.length > QUESTION_MAX_CHARS
    )
      return null;
    out.push(role === 'user' ? { role, text } : { role, text, calls: [] });
  }
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The guard and router for one request, bound to the caller. */
function buildRouter(
  admin: SupabaseClient,
  c: AccountContext,
  notify: (pendingId: string, prompt: string) => void
) {
  const registry = assistantToolRegistry();
  const guard = new AssistGuard({
    db: admin,
    registry,
    rate: new RateLimiter(admin),
    loop: new LoopGuard(),
    gate: new ConfirmationGate(admin, { registry }),
  });
  const router = createModelToolRouter(
    guard,
    createAssistantToolHandlers({
      userId: c.userId,
      accountId: c.accountId,
      rls: c.supabase,
      admin,
      role: c.role,
      staffMemory: staffMemoryDeps(),
    }),
    // The human prompt (with its nonce) goes to the person in this
    // response, never into the model's context.
    async (_ctx, pendingId, prompt) => notify(pendingId, prompt)
  );
  return { router, registry };
}

/**
 * Run the one call a person has confirmed. The pending row names the
 * tool and arguments (the model supplies neither here); the guard
 * consumes the confirmation for exactly that call, once.
 */
async function resumeConfirmed(
  admin: SupabaseClient,
  c: AccountContext,
  pendingId: unknown
) {
  if (typeof pendingId !== 'string' || !UUID.test(pendingId))
    return NextResponse.json(
      { error: 'Invalid pending id', code: 'invalid_request' },
      { status: 400 }
    );
  const { data } = await admin
    .from('assist_pending_actions')
    .select('tool, args, user_id, account_id, status')
    .eq('id', pendingId)
    .maybeSingle();
  const row = data as {
    tool: string;
    args: unknown;
    user_id: string;
    account_id: string;
    status: string;
  } | null;
  // Someone else's pending action answers like a missing one.
  if (
    !row ||
    row.user_id.toLowerCase() !== c.userId.toLowerCase() ||
    row.account_id.toLowerCase() !== c.accountId.toLowerCase()
  )
    return NextResponse.json(
      { error: 'Not found', code: 'not_found' },
      { status: 404 }
    );
  if (row.status !== 'confirmed')
    return NextResponse.json(
      {
        error:
          row.status === 'expired'
            ? 'This request expired.'
            : 'This action has not been confirmed.',
        code: row.status === 'expired' ? 'expired' : 'not_confirmed',
      },
      { status: 409 }
    );
  const { router, registry } = buildRouter(admin, c, () => {});
  if (registry.risk(row.tool) !== 'WRITE')
    return NextResponse.json(
      { error: 'Not a confirmable action.', code: 'not_confirmable' },
      { status: 409 }
    );
  const r = await router.execute(
    {
      runId: crypto.randomUUID(),
      userId: c.userId,
      workspaceId: c.accountId,
      mode: 'supervised',
    },
    { tool: row.tool, args: row.args, pendingId }
  );
  if (r.status === 'ok')
    return NextResponse.json({
      answer: 'Done.',
      stoppedBy: 'answer',
      calls: [{ tool: row.tool, status: 'ok' }],
    });
  if (r.status === 'error')
    return NextResponse.json(
      { error: r.message, code: 'tool_error' },
      { status: 422 }
    );
  return NextResponse.json(
    {
      error: 'The action was not allowed.',
      code: r.status === 'denied' ? r.reason : 'not_confirmed',
    },
    { status: 409 }
  );
}

export async function POST(request: Request) {
  try {
    const ctx = assertSalesAccess(await requireRole('agent'));
    const { userId, accountId } = ctx;

    const body = (await request.json().catch(() => null)) as {
      message?: unknown;
      history?: unknown;
      resume?: { pendingId?: unknown };
    } | null;
    if (body?.resume)
      return await resumeConfirmed(supabaseAdmin(), ctx, body.resume.pendingId);
    const message =
      typeof body?.message === 'string' ? body.message.trim() : '';
    const history = parseHistory(body?.history);
    if (!message || message.length > QUESTION_MAX_CHARS || history === null)
      return NextResponse.json(
        {
          error: 'Send a message of up to 2,000 characters.',
          code: 'invalid_request',
        },
        { status: 400 }
      );

    const admin = supabaseAdmin();
    const config = await loadAiConfig(admin, accountId).catch((err) => {
      console.error('[assist/chat] loadAiConfig error:', err);
      throw new AiError('Stored API key could not be decrypted.', {
        code: 'key_decrypt_failed',
        status: 400,
      });
    });
    if (!config)
      return NextResponse.json(
        {
          error:
            'AI assistant is not set up. Enable it in AI Agents → Assistant.',
          code: 'ai_not_configured',
        },
        { status: 400 }
      );

    // Customer data goes to the account's AI provider: the privacy
    // register decides (224), as for every other AI path.
    await assertAiTransfer(
      config,
      'assistant',
      config.model,
      promptSize(ASSISTANT_SYSTEM_PROMPT, [
        ...history.map((t) => ({ content: 'text' in t ? t.text : '' })),
        { content: message },
      ])
    );

    let pending: { id: string; prompt: string } | null = null;
    const { router } = buildRouter(admin, ctx, (id, prompt) => {
      pending = { id, prompt };
    });

    const model = createToolModel(config);
    const result = await runAssistant({
      model,
      router,
      ctx: {
        runId: crypto.randomUUID(),
        userId,
        workspaceId: accountId,
        // Supervised: a WRITE tool is never run without a person's OK.
        mode: 'supervised',
      },
      system: ASSISTANT_SYSTEM_PROMPT,
      tools: [...READ_TOOL_DEFS, ...WRITE_TOOL_DEFS],
      question: message,
      history,
    });

    void logAiUsage(admin, {
      accountId,
      conversationId: null,
      mode: 'assistant',
      provider: config.provider,
      model: config.model,
      usage: result.usage,
    });

    return NextResponse.json({
      answer: result.answer,
      stoppedBy: result.stoppedBy,
      calls: result.calls,
      ...(result.stoppedBy === 'needs_confirmation' && pending
        ? { pending }
        : {}),
    });
  } catch (err) {
    if (err instanceof AiError)
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      );
    return toErrorResponse(err);
  }
}
