// ============================================================
// POST /api/pbx/calls/{callId}/analysis — a sales call's analysis
// (migration 400, docs/call-transcripts.md "Call analysis").
//
// Body: { run?: boolean, locale? }
//   run false (default)  the saved analysis → { status: 'done', analysis }
//                        or { status: 'none' }
//   run true             analyse the call now (or again), save, answer it
//
// A report is the transcript in other words, so it is opened as a
// transcript is (the transcript route's steps, in order):
//  1. the call is read on the caller's client: one they cannot see is
//     404 and nothing below runs;
//  2. an agent and up, or a call reviewer (198), else 403;
//  3. a saved report is shown only after a 'transcript' row is written
//     to call_access_log on the service role, whose guard refuses a
//     recording that is not playable (409, nothing sent).
// Running it is the workspace's Assistant (the same switch, roles and AI
// key as the call Assistant's "Summarise", agents and up): the transcript
// is read through 019a's guarded router as the READ tool `call_read`
// (which writes that same access row), masked before the model sees it,
// and the model call goes through the AI transfer rule (generateReply),
// logged as 'chat_assist'.
//
// The coaching (a score out of 10 and advice about our team member) is
// saved with the report but sent only to a team leader and up or a call
// reviewer (`analysisView`); anyone else never receives it.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { generateReply } from '@/lib/ai/generate';
import { AiError, type AiConfig, type ChatMessage } from '@/lib/ai/types';
import { logAiUsage, logFailedAiUsage } from '@/lib/ai/usage';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { buildCallAnalysisPrompt } from '@/lib/call-analysis/prompt';
import { parseCallAnalysis } from '@/lib/call-analysis/report';
import { readCallAnalysis, saveCallAnalysis } from '@/lib/call-analysis/store';
import { analysisView } from '@/lib/call-analysis/view';
import { callAssistHandlers, type CallRead } from '@/lib/call-assist/handlers';
import {
  callAssistContext,
  createCallAssistRouter,
} from '@/lib/call-assist/router';
import { chatAssistGate, chatAssistRefusalBody } from '@/lib/chat-assist/gate';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';
import { pbxServiceDb } from '@/lib/pbx/admin';
import { seesAllCalls } from '@/lib/pbx/call-reviewers';
import { UUID, fail, logRecordingAccess, visibleCall } from '@/lib/pbx/calls';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { DEFAULT_LOCALE, isLocale } from '@/i18n/locales';

export const maxDuration = 60;

const NO_STORE = { 'Cache-Control': 'no-store' };
const READ_REFUSALS: Record<string, number> = {
  not_found: 404,
  refused: 409,
  no_transcript: 409,
};

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireRole('viewer');
    const { id } = await context.params;
    if (!UUID.test(id)) return fail('Call not found', 404);

    const call = await visibleCall(ctx.supabase, id);
    if (!call || call.account_id !== ctx.accountId)
      return fail('Call not found', 404);
    const reviewer = await seesAllCalls(ctx);
    if (!hasMinRole(ctx.role, 'agent') && !reviewer)
      return fail('Only an agent or above can read a call analysis', 403);
    const seesCoaching = reviewer || hasMinRole(ctx.role, 'team_leader');

    const body = (await request.json().catch(() => null)) as {
      run?: unknown;
      locale?: unknown;
    } | null;
    const service = pbxServiceDb();

    if (body?.run !== true) {
      // Nothing saved logs no read.
      if (!(await readCallAnalysis(service, call)))
        return NextResponse.json({ status: 'none' }, { headers: NO_STORE });
      const refused = await logRecordingAccess(
        service,
        call,
        ctx.userId,
        'transcript'
      );
      if (refused) return refused;
      // Read again after the log: an erasure since takes the report.
      const row = await readCallAnalysis(service, call);
      const view = row && analysisView(row, seesCoaching);
      if (!view)
        return NextResponse.json({ status: 'none' }, { headers: NO_STORE });
      return NextResponse.json(
        { status: 'done', analysis: view },
        { headers: NO_STORE }
      );
    }

    // ---------- Run it: the Assistant ----------
    const gate = chatAssistGate({
      role: ctx.role,
      enabled: await readChatAssistEnabled(ctx.supabase, ctx.accountId),
    });
    if (!gate.ok)
      return NextResponse.json(chatAssistRefusalBody(gate.reason), {
        status: 403,
      });
    const locale = isLocale(body.locale) ? body.locale : DEFAULT_LOCALE;

    const userLimit = checkRateLimit(
      `call-analysis:${ctx.userId}`,
      RATE_LIMITS.aiDraft
    );
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = checkRateLimit(
      `call-analysis-acct:${ctx.accountId}`,
      RATE_LIMITS.aiDraftAccount
    );
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const admin = supabaseAdmin();
    const config = await loadAiConfig(admin, ctx.accountId).catch(() => {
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
        rls: ctx.supabase,
        service,
        accountId: ctx.accountId,
        userId: ctx.userId,
        callId: call.id,
      })
    );
    const read = await assist.router.execute(
      callAssistContext({ userId: ctx.userId, accountId: ctx.accountId }),
      { tool: 'call_read', args: { callId: call.id } }
    );
    if (read.status !== 'ok') {
      if (read.status === 'error' && READ_REFUSALS[read.message])
        return NextResponse.json(
          { error: read.message, code: read.message },
          { status: READ_REFUSALS[read.message] }
        );
      const reason = read.status === 'denied' ? read.reason : 'READ_FAILED';
      return NextResponse.json(
        { error: 'The call could not be read now.', code: reason },
        { status: reason === 'RATE_LIMITED' ? 429 : 503 }
      );
    }
    const { facts, transcript } = read.result as CallRead;

    const p = buildCallAnalysisPrompt({ facts, transcript, locale });
    const text = await runModel(
      config,
      p.systemPrompt,
      p.messages,
      ctx.accountId
    );
    const analysis = parseCallAnalysis(text);
    if (!analysis)
      return NextResponse.json(
        { error: 'The analysis came back empty.', code: 'empty' },
        { status: 502 }
      );

    const saved = await saveCallAnalysis(service, {
      callId: call.id,
      accountId: ctx.accountId,
      userId: ctx.userId,
      analysis,
      locale,
      model: config.model,
    });
    if (saved.result === 'no_transcript')
      return NextResponse.json(
        { error: 'no_transcript', code: 'no_transcript' },
        { status: 409 }
      );
    const view = saved.row && analysisView(saved.row, seesCoaching);
    if (!view)
      return NextResponse.json(
        { error: 'The analysis could not be saved.', code: 'save_failed' },
        { status: 503 }
      );
    return NextResponse.json(
      { status: 'done', analysis: view },
      { headers: NO_STORE }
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
    console.error('[call-analysis] usage log skipped:', logErr);
  }
  return text;
}
