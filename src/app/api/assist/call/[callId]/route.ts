// ============================================================
// POST /api/assist/call/[callId] — the call Assistant
// (docs/call-transcripts.md).
//
// Body: { locale? } → { summary, cards }
//   summary  3-5 sentences: why they talked, what was agreed, what is open
//   cards    at most two follow-up tasks, each HELD for the person's
//            confirmation; nothing is created here
//
// The same switch and roles as the inbox and case panels (migration 323,
// agents and up). The call is read through 019a's guarded router as a
// READ tool (`call_read`): a call the caller cannot see is 404; reading
// it writes a 'transcript' row in call_access_log first, refused (409)
// when the recording is not playable; a call with no transcript is 409
// `no_transcript`. The transcript is masked before the model sees it
// (`prompt.ts`), and the model call is the workspace's own key, logged
// as 'chat_assist', through the AI transfer rule (generateReply).
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { AiError, type AiConfig, type ChatMessage } from '@/lib/ai/types';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { callAssistHandlers, type CallRead } from '@/lib/call-assist/handlers';
import { planCallAssist } from '@/lib/call-assist/plan';
import { buildCallAssistPrompt } from '@/lib/call-assist/prompt';
import {
  callAssistContext,
  createCallAssistRouter,
  holdCallTasks,
} from '@/lib/call-assist/router';
import { chatAssistGate, chatAssistRefusalBody } from '@/lib/chat-assist/gate';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';
import { pbxServiceDb } from '@/lib/pbx/admin';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { DEFAULT_LOCALE, isLocale } from '@/i18n/locales';

export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_REFUSALS: Record<string, number> = {
  not_found: 404,
  refused: 409,
  no_transcript: 409,
};

type Params = { params: Promise<{ callId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId, role } = await requireRole('viewer');
    const { callId } = await params;
    if (!UUID.test(callId))
      return NextResponse.json({ error: 'Call not found' }, { status: 404 });

    const gate = chatAssistGate({
      role,
      enabled: await readChatAssistEnabled(supabase, accountId),
    });
    if (!gate.ok)
      return NextResponse.json(chatAssistRefusalBody(gate.reason), {
        status: 403,
      });

    const body = (await request.json().catch(() => null)) as {
      locale?: unknown;
    } | null;
    const locale = isLocale(body?.locale) ? body.locale : DEFAULT_LOCALE;

    const userLimit = checkRateLimit(
      `call-assist:${userId}`,
      RATE_LIMITS.aiDraft
    );
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = checkRateLimit(
      `call-assist-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount
    );
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const admin = supabaseAdmin();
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

    const assist = createCallAssistRouter(
      admin,
      callAssistHandlers({
        rls: supabase,
        service: pbxServiceDb(),
        accountId,
        userId,
        callId,
      })
    );
    const ctx = callAssistContext({ userId, accountId });
    const read = await assist.router.execute(ctx, {
      tool: 'call_read',
      args: { callId },
    });
    if (read.status !== 'ok') {
      if (read.status === 'error' && READ_REFUSALS[read.message])
        return NextResponse.json(
          { error: read.message, code: read.message },
          { status: READ_REFUSALS[read.message] }
        );
      const reason = read.status === 'denied' ? read.reason : 'READ_FAILED';
      return NextResponse.json(
        { error: 'The assistant could not read the call now.', code: reason },
        { status: reason === 'RATE_LIMITED' ? 429 : 503 }
      );
    }
    const { facts, transcript } = read.result as CallRead;

    const p = buildCallAssistPrompt({ facts, transcript, locale });
    const text = await runModel(config, p.systemPrompt, p.messages, accountId);
    const plan = planCallAssist(text, { callId, now: new Date() });
    if (!plan.summary && plan.tasks.length === 0)
      return NextResponse.json(
        { error: 'The assistant could not answer.', code: 'empty' },
        { status: 502 }
      );
    // Each task is held for the person; nothing is created here.
    const cards = await holdCallTasks(assist, ctx, plan.tasks);
    return NextResponse.json(
      { summary: plan.summary, cards },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    if (err instanceof AiError)
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      );
    return toErrorResponse(err);
  }
}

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
    console.error('[assist/call] usage log skipped:', logErr);
  }
  return text;
}
