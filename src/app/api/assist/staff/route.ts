// ============================================================
// POST /api/assist/staff — ask the staff assistant.
//
// Body: { message: string, history?: { role, text, notes? }[] }
//   message  trimmed, then 1..2000 characters
//   history  at most 10 earlier turns, role 'user' | 'assistant', text a
//            string of at most 2000 characters; an answer's notes: what
//            became of each note it prepared (`EarlierNote`)
// 200 → { answer, stoppedBy, calls, cards }, the loop's result as it is.
//   cards are the notes it prepared: held for the person, not saved. They
//   save one through POST ./run (or change it first, ./revise).
// Else → { error, code }: the text is always ours, never a provider's or
// the database's words; the panel shows a failure by its code only.
//
// Order, each refusal before the next step runs:
//   1. who is asking (getCurrentAccount; its errors via toErrorResponse);
//   2. role and department: agent and up, not a bank guest, outside a
//      restricted sales department (the flag assertSalesAccess refuses
//      on) → 403 staff_assist_role;
//   3. the workspace switch (420, fails closed) → 403 staff_assist_off;
//   4. the body → 400 bad_request;
//   5. rate limits, per user and per account, the case Assistant's
//      budgets → 429 rate_limited;
//   6. the workspace's AI key, as the case Assistant loads it → 400
//      ai_not_configured / key_decrypt_failed;
//   7. the loop: its tools read through the caller's RLS client.
//      A spend-cap stop → 429 ai_spend_cap, any other failure → 502
//      ai_failed.
// Nothing here is cached: every answer is no-store.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { AI_SPEND_CAP_CODE } from '@/lib/ai/provider-call';
import { AiError } from '@/lib/ai/types';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import type { RateLimitResult } from '@/lib/rate-limit';
import { staffAssistRefusal } from '@/lib/staff-assist/access';
import { MAX_NOTES_PER_QUESTION } from '@/lib/staff-assist/hold-notes';
import {
  EARLIER_NAME_MAX_CHARS,
  NOTE_FATES,
  NOTE_MAX_CHARS,
  type EarlierNote,
} from '@/lib/staff-assist/note-card';
import { runStaffAssist, type StaffAssistTurn } from '@/lib/staff-assist/run';
import { LOCALE_COOKIE, resolveLocale } from '@/i18n/locales';

export const maxDuration = 60;

const MESSAGE_MAX_CHARS = 2_000;
const HISTORY_MAX_TURNS = 10;
const ROLES: readonly unknown[] = ['user', 'assistant'];

const NO_STORE = { 'Cache-Control': 'no-store' };

function fail(
  code: string,
  error: string,
  status: number,
  headers: Record<string, string> = {}
): NextResponse {
  return NextResponse.json(
    { error, code },
    { status, headers: { ...headers, ...NO_STORE } }
  );
}

function rateLimited(result: RateLimitResult): NextResponse {
  const retryAfter = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
  return fail('rate_limited', 'Too many questions. Try again shortly.', 429, {
    'Retry-After': String(retryAfter),
  });
}

const LOCALE_COOKIE_RE = new RegExp(`(?:^|;\\s*)${LOCALE_COOKIE}=([^;]*)`);

/** The caller's app language (the `NEXT_LOCALE` cookie, else the
 *  workspace default): only a hint to the model, which answers in the
 *  language of the question. */
function requestLocale(request: Request): string {
  const m = LOCALE_COOKIE_RE.exec(request.headers.get('cookie') ?? '');
  return resolveLocale(m?.[1]);
}

/** An earlier answer's notes, or null when they are not the contract's. */
function parseEarlierNotes(raw: unknown): EarlierNote[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_NOTES_PER_QUESTION) return null;
  const notes: EarlierNote[] = [];
  for (const n of raw as unknown[]) {
    if (!n || typeof n !== 'object') return null;
    const { fate, customer, note } = n as Record<string, unknown>;
    if (!(NOTE_FATES as readonly unknown[]).includes(fate)) return null;
    if (
      customer !== null &&
      (typeof customer !== 'string' || customer.length > EARLIER_NAME_MAX_CHARS)
    )
      return null;
    if (typeof note !== 'string' || note.length > NOTE_MAX_CHARS) return null;
    notes.push({ fate: fate as EarlierNote['fate'], customer, note });
  }
  return notes;
}

/** The request body, or null when it is not exactly the contract's shape. */
function parseStaffAssistBody(
  raw: unknown
): { message: string; history: StaffAssistTurn[] } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const body = raw as { message?: unknown; history?: unknown };
  if (typeof body.message !== 'string') return null;
  const message = body.message.trim();
  if (message.length < 1 || message.length > MESSAGE_MAX_CHARS) return null;

  if (body.history === undefined) return { message, history: [] };
  if (!Array.isArray(body.history)) return null;
  if (body.history.length > HISTORY_MAX_TURNS) return null;
  const history: StaffAssistTurn[] = [];
  for (const turn of body.history as unknown[]) {
    if (!turn || typeof turn !== 'object') return null;
    const { role, text, notes } = turn as Record<string, unknown>;
    if (!ROLES.includes(role)) return null;
    if (typeof text !== 'string' || text.length > MESSAGE_MAX_CHARS)
      return null;
    const read: StaffAssistTurn = {
      role: role as StaffAssistTurn['role'],
      text,
    };
    if (notes !== undefined) {
      const earlier = parseEarlierNotes(notes);
      if (!earlier || role !== 'assistant') return null;
      read.notes = earlier;
    }
    history.push(read);
  }
  return { message, history };
}

export async function POST(request: Request) {
  let account;
  try {
    account = await getCurrentAccount();
  } catch (err) {
    const res = toErrorResponse(err);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }
  const { supabase, accountId, userId } = account;

  try {
    const refusal = await staffAssistRefusal(account);
    if (refusal) return fail(refusal.code, refusal.error, 403);

    const body = parseStaffAssistBody(await request.json().catch(() => null));
    if (!body) return fail('bad_request', 'Invalid request.', 400);

    const userLimit = checkRateLimit(
      `staff-assist:${userId}`,
      RATE_LIMITS.aiDraft
    );
    if (!userLimit.success) return rateLimited(userLimit);
    const accountLimit = checkRateLimit(
      `staff-assist-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount
    );
    if (!accountLimit.success) return rateLimited(accountLimit);

    const admin = supabaseAdmin();

    // ai_configs holds the encrypted key: admin-only under RLS, so the
    // service role reads it, scoped to the caller's account.
    let config;
    try {
      config = await loadAiConfig(admin, accountId);
    } catch {
      return fail(
        'key_decrypt_failed',
        'Stored API key could not be decrypted.',
        400
      );
    }
    if (!config)
      return fail(
        'ai_not_configured',
        'AI is not set up. Enable it in AI Agents → Assistant.',
        400
      );

    const result = await runStaffAssist({
      config,
      userId,
      accountId,
      rls: supabase,
      admin,
      message: body.message,
      history: body.history,
      locale: requestLocale(request),
    });
    return NextResponse.json(
      {
        answer: result.answer,
        stoppedBy: result.stoppedBy,
        calls: result.calls,
        cards: result.cards,
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    if (err instanceof AiError && err.code === AI_SPEND_CAP_CODE)
      return fail(
        'ai_spend_cap',
        "The workspace's AI spending limit has been reached.",
        429
      );
    console.error(
      '[assist/staff] failed:',
      err instanceof AiError ? `AiError ${err.code}` : err
    );
    return fail('ai_failed', 'The assistant could not answer now.', 502);
  }
}
