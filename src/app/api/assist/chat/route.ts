// ============================================================
// POST /api/assist/chat — the staff assistant (module 019, read-only).
//
// Body: { message: string, history?: [{ role: 'user'|'assistant', text }] }
// Returns: { answer, stoppedBy, calls: [{ tool, status }] }
//
// The model gets three READ tools that run as the caller (their RLS
// client; cases through case_inbox with them as actor). Every call goes
// through the guard (rate limit, loop cap, audit). Nothing is sent,
// changed or exported. The spend is logged as ai_usage_log mode
// 'assistant'. Needs migration 258 for the usage row; the assistant
// itself works without it (logging is best effort).
// ============================================================

import { NextResponse } from 'next/server';

import {
  assertSalesAccess,
  requireRole,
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
import { createReadToolHandlers, readToolRegistry } from '@/lib/assist/tools';
import { READ_TOOL_DEFS } from '@/lib/assist/tools/defs';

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

export async function POST(request: Request) {
  try {
    const ctx = assertSalesAccess(await requireRole('agent'));
    const { supabase, userId, accountId } = ctx;

    const body = (await request.json().catch(() => null)) as {
      message?: unknown;
      history?: unknown;
    } | null;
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

    const registry = readToolRegistry();
    const guard = new AssistGuard({
      db: admin,
      registry,
      rate: new RateLimiter(admin),
      loop: new LoopGuard(),
      gate: new ConfirmationGate(admin, { registry }),
    });
    const router = createModelToolRouter(
      guard,
      createReadToolHandlers({ userId, accountId, rls: supabase, admin }),
      // No write tool exists, so nothing can ask for a person. If one
      // ever did, failing here cancels the pending row (nothing runs).
      async () => {
        throw new Error('no confirmation channel');
      }
    );

    const model = createToolModel(config);
    const result = await runAssistant({
      model,
      router,
      ctx: { runId: crypto.randomUUID(), userId, workspaceId: accountId },
      system: ASSISTANT_SYSTEM_PROMPT,
      tools: READ_TOOL_DEFS,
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
