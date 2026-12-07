// ============================================================
// /api/conversations/[id]/conversion — a chat's conversion chance
// (migration 387, docs/conversion-chance.md).
//
//   GET  (viewer+)  -> { status, latest, history }: the workspace switch,
//        whether the sidecar and an OpenAI key are there, whether this
//        chat can be scored, and its last 10 scores (the caller's RLS).
//   POST (agent+)   -> { score, hidden }: runs one check, stores it, and
//        returns it as the caller's RLS shows it. A score whose case floor
//        or cap comes from a case the caller cannot read is stored but
//        not shown to them: { score: null, hidden: true }.
//
// The conversation is read through the caller's own RLS client before
// anything else: a chat they cannot see, or one in another workspace,
// is 404. A personal chat is never scored (409 personal_chat), nor an
// HR or other department's chat (409 not_sales_chat). Off: 403
// conversion_disabled. No sidecar: 503 conversion_not_configured. No
// OpenAI key: 409 no_openai_key. Rate limits: 10 a minute per person,
// 30 per workspace. Errors are { error, code }.
// ============================================================

import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { loadAiConfig } from '@/lib/ai/config';
import { notSalesChat } from '@/lib/ai/not-sales-chat';
import { AiError } from '@/lib/ai/types';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isUuid } from '@/lib/coordinators/errors';
import { conversionServerConfig } from '@/lib/conversion/client';
import {
  ConversionError,
  hasOpenAiKey,
  onAnyHrLine,
  openAiKeyOf,
  readChannelIds,
  readConversionEnabled,
  readScores,
  runConversionCheck,
  type CheckConversation,
} from '@/lib/conversion/server';
import type { ConversionView } from '@/lib/conversion/view';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';

// Translation plus the sidecar's 60 s.
export const maxDuration = 120;

const NO_STORE = { 'Cache-Control': 'no-store' };

const MESSAGES: Record<string, string> = {
  invalid_request: 'Invalid chat id.',
  not_found: 'Chat not found.',
  personal_chat: 'A personal chat is never scored.',
  not_sales_chat: 'Only sales chats are scored.',
  conversion_disabled: 'Conversion chance is switched off for this workspace.',
  conversion_not_configured: 'The conversion model server is not set up.',
  no_openai_key: 'An OpenAI key is needed (AI Agents → Assistant).',
  no_messages: 'This chat has no messages to score yet.',
  conversion_unreachable: 'The conversion model server could not be reached.',
  conversion_busy: 'The conversion model is busy. Try again in a minute.',
  conversion_timeout: 'The conversion model took too long. Try again.',
  openai_key_rejected: 'OpenAI refused the workspace key.',
  openai_unavailable: 'OpenAI could not be reached. Try again.',
  conversion_failed: 'The conversion model could not score this chat.',
  store_failed: 'The score could not be saved.',
};

function refuse(code: string, status: number): NextResponse {
  return NextResponse.json(
    { error: MESSAGES[code] ?? 'Something went wrong.', code },
    { status, headers: NO_STORE }
  );
}

interface ConversationRow extends CheckConversation {
  personal_owner_id: string | null;
  inbox_department: string | null;
}

/** The chat as the caller's RLS shows it, in the active workspace; null = 404. */
async function readConversation(
  db: SupabaseClient,
  accountId: string,
  id: string
): Promise<ConversationRow | null> {
  const { data, error } = await db
    .from('conversations')
    .select(
      'id, account_id, contact_id, chat_sub_tag_id, personal_owner_id, inbox_department'
    )
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`conversation read: ${error.code}`);
  const row = data as ConversationRow | null;
  return row && row.account_id === accountId ? row : null;
}

/** Why this chat is not a sales chat (HR, another department), or null. */
async function notSales(
  db: SupabaseClient,
  row: ConversationRow
): Promise<boolean> {
  const admin = supabaseAdmin();
  const reason = await notSalesChat(admin, {
    conversationId: row.id,
    inboxDepartment: row.inbox_department,
    inboundChannelId: null,
    readOnly: true,
  });
  if (reason !== null) return true;
  // A chat that came in on an HR line, like the run itself refuses.
  return onAnyHrLine(admin, row.id, await readChannelIds(db, row.id));
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId } = await requireRole('viewer');
    const { id } = await context.params;
    if (!isUuid(id)) return refuse('invalid_request', 400);
    const row = await readConversation(supabase, accountId, id);
    if (!row) return refuse('not_found', 404);

    const personal = row.personal_owner_id !== null;
    const [enabled, openAiKey, isNotSales, history] = await Promise.all([
      readConversionEnabled(supabase, accountId),
      hasOpenAiKey(accountId),
      personal ? Promise.resolve(false) : notSales(supabase, row),
      personal ? Promise.resolve([]) : readScores(supabase, accountId, id),
    ]);
    const view: ConversionView = {
      status: {
        enabled,
        configured: conversionServerConfig() !== null,
        openAiKey,
        personal,
        notSales: isNotSales,
      },
      latest: history[0] ?? null,
      history,
    };
    return NextResponse.json(view, { headers: NO_STORE });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');
    const { id } = await context.params;
    if (!isUuid(id)) return refuse('invalid_request', 400);

    const userLimit = checkRateLimit(
      `conversion:${userId}`,
      RATE_LIMITS.conversionCheck
    );
    if (!userLimit.success) return rateLimitResponse(userLimit);

    const row = await readConversation(supabase, accountId, id);
    if (!row) return refuse('not_found', 404);
    // Bots and AI never touch a personal chat.
    if (row.personal_owner_id !== null) return refuse('personal_chat', 409);
    if (await notSales(supabase, row)) return refuse('not_sales_chat', 409);
    if (!(await readConversionEnabled(supabase, accountId)))
      return refuse('conversion_disabled', 403);
    if (!conversionServerConfig())
      return refuse('conversion_not_configured', 503);

    const accountLimit = checkRateLimit(
      `conversion-acct:${accountId}`,
      RATE_LIMITS.conversionCheckAccount
    );
    if (!accountLimit.success) return rateLimitResponse(accountLimit);

    const admin = supabaseAdmin();
    const config = await loadAiConfig(admin, accountId).catch((err) => {
      console.error('[conversion] loadAiConfig error:', err);
      throw new AiError('Stored API key could not be decrypted.', {
        code: 'key_decrypt_failed',
        status: 400,
      });
    });
    const key = config ? openAiKeyOf(config) : null;
    if (!config || !key) return refuse('no_openai_key', 409);

    const { score, hidden } = await runConversionCheck({
      db: supabase,
      admin,
      config,
      openAiApiKey: key,
      accountId,
      userId,
      conversation: row,
    });
    return NextResponse.json({ score, hidden }, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof ConversionError) return refuse(err.code, err.status);
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status, headers: NO_STORE }
      );
    }
    return toErrorResponse(err);
  }
}
