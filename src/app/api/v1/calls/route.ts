// ============================================================
// GET /api/v1/calls — the workspace's customer calls, newest first
// (scope calls:read). Keyset-paginated. Filters: contact_id,
// conversation_id, deal_id, agent (a user id), direction
// (inbound/outbound), status, missed (true: inbound calls nobody
// answered), since / until (started_at, ISO times with a zone).
//
// Each call is its log line (lib/api/v1/calls.ts): never a recording or
// its URL, never the agent's call note, never a call between colleagues
// or an erased call. A key sees the whole workspace's calls, as it does
// its contacts and chats.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { okList, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  parseListParams,
  keysetFilter,
  buildPage,
} from '@/lib/api/v1/pagination';
import {
  CALL_COLUMNS,
  MISSED_STATUSES,
  parseCallFilters,
  personalConversationIds,
  serializeCall,
} from '@/lib/api/v1/calls';
import { loadPeople } from '@/lib/api/v1/deals';

type Row = { id: string; created_at: string } & Record<string, unknown>;

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'calls:read');
    const { limit, cursor } = parseListParams(request);
    const parsed = parseCallFilters(new URL(request.url).searchParams);
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const f = parsed.filters;
    // Asking by a personal chat's id answers what any other unknown
    // chat answers: nothing.
    if (f.conversation_id) {
      const asked = await personalConversationIds(ctx.supabase, ctx.accountId, [
        f.conversation_id,
      ]);
      if (asked.has(f.conversation_id)) return okList([], null);
    }

    let query = ctx.supabase
      .from('calls')
      .select(CALL_COLUMNS)
      .eq('account_id', ctx.accountId)
      .neq('direction', 'internal')
      .is('erased_at', null);
    if (f.contact_id) query = query.eq('contact_id', f.contact_id);
    if (f.conversation_id)
      query = query.eq('conversation_id', f.conversation_id);
    if (f.deal_id) query = query.eq('deal_id', f.deal_id);
    if (f.agent) query = query.eq('user_id', f.agent);
    if (f.direction) query = query.eq('direction', f.direction);
    if (f.status) query = query.eq('status', f.status);
    if (f.missed === true)
      query = query
        .eq('direction', 'inbound')
        .in('status', [...MISSED_STATUSES]);
    if (f.missed === false)
      query = query.not('status', 'in', `(${MISSED_STATUSES.join(',')})`);
    if (f.since) query = query.gte('started_at', f.since);
    if (f.until) query = query.lt('started_at', f.until);
    query = query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);
    const kf = keysetFilter(cursor);
    if (kf) query = query.or(kf);

    const { data, error } = await query;
    if (error) {
      console.error('[api/v1/calls] list error:', error.code);
      return fail('internal', 'Failed to list calls', 500);
    }
    const { items, nextCursor } = buildPage((data ?? []) as Row[], limit);
    const [people, personal] = await Promise.all([
      loadPeople(ctx.supabase, ctx.accountId, {
        userIds: items.map((c) => c.user_id as string).filter(Boolean),
      }),
      personalConversationIds(
        ctx.supabase,
        ctx.accountId,
        items.map((c) => c.conversation_id as string | null)
      ),
    ]);
    return okList(
      items.map((c) => serializeCall(c, people, personal)),
      nextCursor
    );
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
