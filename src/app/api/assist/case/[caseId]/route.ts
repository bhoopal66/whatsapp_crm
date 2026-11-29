// ============================================================
// POST /api/assist/case/[caseId] — the case page's Assistant.
//
// Body: { task: 'brief' | 'ask' | 'suggest', question?, locale? }
//   brief    → { text }   where it stands, what blocks it, next step, risk
//   ask      → { text }   a question about the case, answered from its facts
//   suggest  → { cards }  actions held for the person's confirmation
//
// The same switch and roles as the inbox panel (inbox_assistant_settings,
// migration 323: off until an owner or admin turns it on; agents and up),
// plus the sales areas' department check the case routes make. The case
// is read through 019a's guarded router as a READ tool (`case_read`),
// loaded as the case routes load it, so a case the caller has no role on
// is a 404. Only its facts go to the model: no names, ids, amounts,
// notes or chat (`lib/case-assist/facts.ts`). Suggested actions go
// through the same router as WRITE tools in the supervised mode: each is
// held as a pending action and NOTHING runs until the person confirms it
// (POST /api/assist/pending/[id]) and the panel runs it (POST …/run).
// The model call uses the workspace's own AI key and is logged as mode
// 'chat_assist' with no conversation.
// ============================================================

import { NextResponse, after } from 'next/server';

import {
  assertSalesAccess,
  getCurrentAccount,
  toErrorResponse,
} from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { AiError, type AiConfig, type ChatMessage } from '@/lib/ai/types';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';
import { planCaseActions } from '@/lib/case-assist/actions';
import type { CaseFacts } from '@/lib/case-assist/facts';
import { caseAssistHandlers } from '@/lib/case-assist/handlers';
import {
  buildCaseAskPrompt,
  buildCaseBriefPrompt,
  buildCaseSuggestPrompt,
} from '@/lib/case-assist/prompt';
import {
  caseAssistContext,
  createCaseAssistRouter,
  holdCaseActions,
} from '@/lib/case-assist/router';
import { chatAssistGate, chatAssistRefusalBody } from '@/lib/chat-assist/gate';
import { normalizeQuestion } from '@/lib/chat-assist/prompt';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { DEFAULT_LOCALE, isLocale } from '@/i18n/locales';

export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TASKS = ['brief', 'ask', 'suggest'] as const;
type Task = (typeof TASKS)[number];

type Params = { params: Promise<{ caseId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId, role } = assertSalesAccess(
      await getCurrentAccount()
    );
    const { caseId } = await params;
    if (!UUID.test(caseId))
      return NextResponse.json({ error: 'Case not found' }, { status: 404 });

    const gate = chatAssistGate({
      role,
      enabled: await readChatAssistEnabled(supabase, accountId),
    });
    if (!gate.ok)
      return NextResponse.json(chatAssistRefusalBody(gate.reason), {
        status: 403,
      });

    const body = (await request.json().catch(() => null)) as {
      task?: unknown;
      question?: unknown;
      locale?: unknown;
    } | null;
    const task = body?.task;
    if (!(TASKS as readonly unknown[]).includes(task))
      return NextResponse.json(
        { error: `task must be one of ${TASKS.join(', ')}` },
        { status: 400 }
      );
    const question = normalizeQuestion(body?.question);
    if (task === 'ask' && !question)
      return NextResponse.json(
        { error: 'A question is required' },
        { status: 400 }
      );
    const locale = isLocale(body?.locale) ? body.locale : DEFAULT_LOCALE;

    const userLimit = checkRateLimit(
      `case-assist:${userId}`,
      RATE_LIMITS.aiDraft
    );
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = checkRateLimit(
      `case-assist-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount
    );
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const admin = supabaseAdmin();

    // ai_configs holds the encrypted key: admin-only under RLS, so the
    // service role reads it, scoped to the caller's account.
    const config = await loadAiConfig(admin, accountId).catch(() => {
      throw new AiError('Stored API key could not be decrypted.', {
        code: 'key_decrypt_failed',
        status: 400,
      });
    });
    if (!config)
      return NextResponse.json(
        {
          error: 'AI is not set up. Enable it in AI Agents → Assistant.',
          code: 'ai_not_configured',
        },
        { status: 400 }
      );
    const assist = createCaseAssistRouter(
      admin,
      caseAssistHandlers({
        accountId,
        userId,
        caseId,
        defer: (fn) => after(fn),
      })
    );
    const ctx = caseAssistContext({ userId, accountId });

    // The case, as a READ tool through the guard (rate-limited, audited).
    const read = await assist.router.execute(ctx, {
      tool: 'case_read',
      args: { caseId },
    });
    if (read.status !== 'ok') {
      if (read.status === 'error' && read.message === 'not_found')
        return NextResponse.json({ error: 'Case not found' }, { status: 404 });
      const reason = read.status === 'denied' ? read.reason : 'READ_FAILED';
      return NextResponse.json(
        { error: 'The assistant could not read the case now.', code: reason },
        { status: reason === 'RATE_LIMITED' ? 429 : 503 }
      );
    }
    const facts = read.result as CaseFacts;

    const generate = (systemPrompt: string, messages: ChatMessage[]) =>
      runModel(config, systemPrompt, messages, accountId);

    switch (task as Task) {
      case 'brief': {
        const p = buildCaseBriefPrompt({ facts, locale });
        return NextResponse.json({
          text: await generate(p.systemPrompt, p.messages),
        });
      }
      case 'ask': {
        const p = buildCaseAskPrompt({ facts, question, locale });
        return NextResponse.json({
          text: await generate(p.systemPrompt, p.messages),
        });
      }
      case 'suggest': {
        const p = buildCaseSuggestPrompt({ facts, locale });
        const text = await generate(p.systemPrompt, p.messages);
        const planned = planCaseActions(text, {
          caseId,
          currentStage: facts.stage,
          nextStages: facts.nextStages,
        });
        // Each one is held for the person; nothing runs here.
        const cards = await holdCaseActions(assist, ctx, planned);
        return NextResponse.json({ cards });
      }
    }
  } catch (err) {
    if (err instanceof AiError)
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      );
    return toErrorResponse(err);
  }
}

/** One model call on the workspace's key, its spend logged as 'chat_assist'. */
async function runModel(
  config: AiConfig,
  systemPrompt: string,
  messages: ChatMessage[],
  accountId: string
): Promise<string> {
  const usageArgs = {
    accountId,
    conversationId: null,
    mode: 'chat_assist' as const,
    provider: config.provider,
    model: config.model,
  };
  const { text, usage } = await generateReply({
    config,
    systemPrompt,
    messages,
    purpose: 'chat_assist',
  }).catch(async (err) => {
    await logFailedAiUsage(supabaseAdmin, err, usageArgs);
    throw err;
  });
  try {
    void logAiUsage(supabaseAdmin(), { ...usageArgs, usage });
  } catch (logErr) {
    console.error('[assist/case] usage log skipped:', logErr);
  }
  return text;
}
