// ============================================================
// /api/contacts/[id]/wa-history/messages — the imported messages of a
// customer, newest first, through the CALLER's RLS client.
//
// GET (viewer+) ?before=&q=&limit= → `{ messages, nextBefore }`.
//   before  an ISO time (strictly older rows), or the `nextBefore` of
//           the previous page: `<sent_at>|<id>`, keyset on (sent_at, id)
//           so rows sharing a second are neither skipped nor repeated.
//   q       case-insensitive substring of body or caption; `%`, `_`
//           and `\` match themselves.
//   limit   1–200, default 50.
// `raw` is never in the list (the export carries it).
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isUuid } from '@/lib/memory/contact-http';
import {
  cursorOf,
  ilikeValue,
  keysetCondition,
  loadVisibleContact,
  MESSAGE_LIST_COLUMNS,
  NO_STORE,
  parseCursor,
  refuse,
} from '@/lib/wa-history/http';

type Params = { params: Promise<{ id: string }> };

const LIMIT_DEFAULT = 50;
const LIMIT_MAX = 200;
const Q_MAX = 200;

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('viewer');
    const { id } = await params;
    if (!isUuid(id)) return refuse('invalid_request', 400);

    const search = new URL(request.url).searchParams;
    const limitText = search.get('limit');
    const limit = limitText === null ? LIMIT_DEFAULT : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX)
      return refuse('invalid_limit', 400);
    const beforeText = search.get('before');
    const cursor = beforeText ? parseCursor(beforeText) : null;
    if (beforeText && !cursor) return refuse('invalid_before', 400);
    const q = (search.get('q') ?? '').trim();
    if (q.length > Q_MAX) return refuse('invalid_q', 400);

    if (!(await loadVisibleContact(ctx, id))) return refuse('not_found', 404);

    let query = ctx.supabase
      .from('wa_history_messages')
      .select(MESSAGE_LIST_COLUMNS)
      .eq('account_id', ctx.accountId)
      .eq('contact_id', id);
    if (cursor && cursor.id === null) query = query.lt('sent_at', cursor.at);
    // One `or` parameter carries every disjunction.
    const conditions: string[] = [];
    if (q) {
      const v = ilikeValue(q);
      conditions.push(`or(body.ilike.${v},caption.ilike.${v})`);
    }
    if (cursor && cursor.id !== null)
      conditions.push(
        `or(${keysetCondition({ at: cursor.at, id: cursor.id }, 'lt')})`
      );
    if (conditions.length > 0) query = query.or(`and(${conditions.join(',')})`);

    const { data, error } = await query
      .order('sent_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);
    if (error) throw new Error(`wa_history_messages read: ${error.code}`);
    const rows = (data ?? []) as unknown as Array<{
      id: string;
      sent_at: string;
    }>;
    const messages = rows.slice(0, limit);
    const last = messages[messages.length - 1];
    return NextResponse.json(
      {
        messages,
        nextBefore: rows.length > limit && last ? cursorOf(last) : null,
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
