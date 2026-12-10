// ============================================================
// POST /api/agent-reviews/analyse  { agentId, kind, targetId, locale? }
//   → { analysis, pass }  (migration 403, docs/agent-reviews.md)
//
// The AI's report on one of a new agent's conversations, for their team
// leader to read before scoring it. Nothing is saved here: the review
// route saves it, and keeps the report only with `pass`, a signature
// over exactly this person, agent, conversation and report.
//
//  1. agent_review_candidates, as the caller, must list the
//     conversation: only the agent's team leader, the agent in their
//     first 30 days, the conversation theirs from that window and not
//     yet reviewed.
//  2. The Assistant's gate and switch, rate limits and AI key, as the
//     call Assistant's.
//  3. A call is read through the call Assistant's guarded `call_read`
//     (which writes the call_access_log 'transcript' row first and
//     refuses an unplayable recording); a chat's messages are read on
//     the caller's own client (RLS), only those from the agent's window.
//  4. The text is masked before the model sees it (`transcriptForModel`),
//     with no name, number or id; the model call goes through the AI
//     transfer rule and is counted as Assistant use.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { AiError } from '@/lib/ai/types';
import {
  CHAT_TRANSCRIPT_MAX_MESSAGES,
  type ChatRow,
  chatTranscript,
} from '@/lib/agent-reviews/chat-transcript';
import { candidatesErrorResponse } from '@/lib/agent-reviews/candidates-error';
import { signAnalysis } from '@/lib/agent-reviews/signature';
import type { Candidates } from '@/lib/agent-reviews/types';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  buildCallAnalysisPrompt,
  buildChatAnalysisPrompt,
} from '@/lib/call-analysis/prompt';
import { parseCallAnalysis } from '@/lib/call-analysis/report';
import { runAnalysisModel } from '@/lib/call-analysis/run-model';
import { callAssistHandlers, type CallRead } from '@/lib/call-assist/handlers';
import {
  callAssistContext,
  createCallAssistRouter,
} from '@/lib/call-assist/router';
import { chatAssistGate, chatAssistRefusalBody } from '@/lib/chat-assist/gate';
import { readChatAssistEnabled } from '@/lib/chat-assist/settings';
import { pbxServiceDb } from '@/lib/pbx/admin';
import { UUID } from '@/lib/pbx/calls';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { DEFAULT_LOCALE, isLocale } from '@/i18n/locales';

export const maxDuration = 60;

const READ_REFUSALS: Record<string, number> = {
  not_found: 404,
  refused: 409,
  no_transcript: 409,
};
const DAY_MS = 86_400_000;

function dubaiDay(iso: string | null): string | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + 4 * 3_600_000).toISOString().slice(0, 10);
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('team_leader');
    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const agentId = body?.agentId;
    const kind = body?.kind;
    const targetId = body?.targetId;
    if (
      typeof agentId !== 'string' ||
      !UUID.test(agentId) ||
      (kind !== 'call' && kind !== 'chat') ||
      typeof targetId !== 'string' ||
      !UUID.test(targetId)
    )
      return NextResponse.json(
        { error: 'Pick a conversation to analyse.' },
        { status: 400 }
      );
    const locale = isLocale(body?.locale) ? body.locale : DEFAULT_LOCALE;

    // 1. Is this one of the agent's conversations this leader may pick?
    const cand = await ctx.supabase.rpc('agent_review_candidates', {
      p_agent: agentId,
    });
    if (cand.error) {
      const refused = candidatesErrorResponse(cand.error.message);
      return NextResponse.json(refused.body, { status: refused.status });
    }
    const candidates = cand.data as Candidates;
    const listed =
      kind === 'call'
        ? candidates.calls.some((c) => c.id === targetId)
        : candidates.chats.some((c) => c.id === targetId);
    if (!listed)
      return NextResponse.json(
        { error: 'not_agents_conversation', code: 'not_agents_conversation' },
        { status: 404 }
      );
    // A call offered without a transcript (412) is listened to and scored:
    // the AI has nothing to read, so no model call and no Assistant use.
    if (
      kind === 'call' &&
      candidates.calls.find((c) => c.id === targetId)?.has_transcript === false
    )
      return NextResponse.json(
        { error: 'no_transcript', code: 'no_transcript' },
        { status: 409 }
      );

    // 2. The Assistant.
    const gate = chatAssistGate({
      role: ctx.role,
      enabled: await readChatAssistEnabled(ctx.supabase, ctx.accountId),
    });
    if (!gate.ok)
      return NextResponse.json(chatAssistRefusalBody(gate.reason), {
        status: 403,
      });
    const userLimit = checkRateLimit(
      `agent-review-analyse:${ctx.userId}`,
      RATE_LIMITS.aiDraft
    );
    if (!userLimit.success) return rateLimitResponse(userLimit);
    const accountLimit = checkRateLimit(
      `agent-review-analyse-acct:${ctx.accountId}`,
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

    // 3. The conversation's words, and 4. the model.
    let prompt;
    if (kind === 'call') {
      const assist = createCallAssistRouter(
        admin,
        callAssistHandlers({
          rls: ctx.supabase,
          service: pbxServiceDb(),
          accountId: ctx.accountId,
          userId: ctx.userId,
          callId: targetId,
        })
      );
      const read = await assist.router.execute(
        callAssistContext({ userId: ctx.userId, accountId: ctx.accountId }),
        { tool: 'call_read', args: { callId: targetId } }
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
      prompt = buildCallAnalysisPrompt({ facts, transcript, locale });
    } else {
      const from = new Date(candidates.window_starts_at);
      const to = new Date(from.getTime() + 30 * DAY_MS);
      const { data, error } = await ctx.supabase
        .from('messages')
        .select('sender_type, sender_id, content_text, status, created_at')
        .eq('conversation_id', targetId)
        .in('content_type', ['text', 'interactive'])
        .gte('created_at', from.toISOString())
        .lt('created_at', to.toISOString())
        .order('created_at', { ascending: false })
        .limit(CHAT_TRANSCRIPT_MAX_MESSAGES);
      if (error)
        return NextResponse.json(
          { error: 'The chat could not be read now.' },
          { status: 503 }
        );
      const rows = ((data ?? []) as (ChatRow & { created_at: string })[])
        .slice()
        .reverse();
      const chat = chatTranscript(rows, agentId);
      if (chat.agentMessages === 0)
        return NextResponse.json(
          { error: 'no_transcript', code: 'no_transcript' },
          { status: 409 }
        );
      const lastAgent = [...rows]
        .reverse()
        .find((r) => r.sender_id === agentId);
      prompt = buildChatAnalysisPrompt({
        facts: {
          day: dubaiDay(lastAgent?.created_at ?? null),
          messages: chat.messages,
        },
        transcript: chat.text,
        locale,
      });
    }

    const text = await runAnalysisModel(
      config,
      prompt.systemPrompt,
      prompt.messages,
      ctx.accountId
    );
    const analysis = parseCallAnalysis(text);
    if (!analysis)
      return NextResponse.json(
        { error: 'The analysis came back empty.', code: 'empty' },
        { status: 502 }
      );
    const pass = signAnalysis(
      { userId: ctx.userId, accountId: ctx.accountId, agentId, kind, targetId },
      analysis
    );
    if (!pass)
      return NextResponse.json(
        { error: 'The analysis could not be signed.', code: 'no_key' },
        { status: 503 }
      );
    return NextResponse.json(
      { analysis, pass },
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
