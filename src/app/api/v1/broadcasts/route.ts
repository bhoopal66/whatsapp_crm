// ============================================================
// GET  /api/v1/broadcasts — list campaigns, newest first (scope
//      broadcasts:read or broadcasts:send). Filters: `?status=` and
//      `?since=` (created at or after, an ISO time with a zone).
//      Counts only: never a campaign's recipients.
// POST /api/v1/broadcasts — launch a template broadcast
// (scope: broadcasts:send).
//
// Body:
//   {
//     "name": "July promo",                 // optional label
//     "template_name": "promo_july",        // required, approved template
//     "template_language": "en_US",         // optional (default en_US)
//     "recipients": [                        // required, 1..1000
//       { "to": "+14155550123", "params": ["Jane"] },
//       { "to": "+14155550124" }
//     ],
//     "flow_id": "…",                        // optional, active flow
//                                            //   started on first reply
//     "reply_assignee_id": "…"               // optional, the staff member
//   }                                        //   each first reply goes to
//
// The broadcast + its recipient rows are persisted synchronously, then
// the Meta fan-out runs in `after()` so the request returns fast. Poll
// `GET /api/v1/broadcasts/{id}` for progress.
//
// Response (202):
//   { "data": { "broadcast_id", "status": "sending",
//               "total_recipients", "accepted", "rejected",
//               "reply_assignee_id" } }
//
// Optional `Idempotency-Key` header (or `idempotency_key` field): at most
// one campaign per key (`lib/api/v1/message-keys.ts`). Recipients are
// resolved one by one before the answer, so a caller can give up waiting
// for a request that goes on to create its campaign.
// ============================================================

import { after } from 'next/server';

import { requireApiKey } from '@/lib/auth/api-context';

// The `after()` fan-out below sends to every recipient sequentially and
// runs within this route's max duration (the same constraint the
// webhook route documents). Give it headroom beyond the platform
// default so a modest batch isn't cut off mid-send — which would leave
// recipient rows 'pending' and the broadcast stuck 'sending'. This is a
// bound, not a guarantee: a near-cap (MAX_RECIPIENTS) audience can
// still exceed 60s, so very large sends should be split across
// requests. The broadcast cron continues what is left half an hour later.
export const maxDuration = 60;
import {
  broadcastUnconfirmed,
  claimBroadcastKey,
  hashRequest,
  readIdempotencyKey,
  type BroadcastAnswer,
  type BroadcastClaim,
} from '@/lib/api/v1/message-keys';
import {
  ok,
  okList,
  fail,
  forbidden,
  toApiErrorResponse,
} from '@/lib/api/v1/respond';
import {
  parseListParams,
  keysetFilter,
  buildPage,
} from '@/lib/api/v1/pagination';
import {
  BROADCAST_COLUMNS,
  mayReadBroadcasts,
  parseBroadcastFilters,
} from '@/lib/api/v1/broadcasts';
import { readTemplateValues } from '@/lib/api/v1/template-params';
import { resolveAuditUserId, ContactError } from '@/lib/api/v1/contacts';
import { createBroadcast, BroadcastError } from '@/lib/whatsapp/broadcast-core';
import { runBroadcastPass } from '@/lib/whatsapp/broadcast-pass';
import { claimBroadcastDelivery } from '@/lib/whatsapp/broadcast-resume';

type Row = { id: string; created_at: string } & Record<string, unknown>;

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request);
    if (!mayReadBroadcasts(ctx.scopes))
      throw forbidden("This API key is missing the 'broadcasts:read' scope");
    const { limit, cursor } = parseListParams(request);
    const parsed = parseBroadcastFilters(new URL(request.url).searchParams);
    if (!parsed.ok) return fail('bad_request', parsed.message, 400);
    const f = parsed.filters;

    let query = ctx.supabase
      .from('broadcasts')
      .select(BROADCAST_COLUMNS)
      .eq('account_id', ctx.accountId);
    if (f.status) query = query.eq('status', f.status);
    if (f.since) query = query.gte('created_at', f.since);
    query = query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);
    const kf = keysetFilter(cursor);
    if (kf) query = query.or(kf);

    const { data, error } = await query;
    if (error) {
      console.error('[api/v1/broadcasts] list error:', error.code);
      return fail('internal', 'Failed to list broadcasts', 500);
    }
    const { items, nextCursor } = buildPage((data ?? []) as Row[], limit);
    return okList(items, nextCursor);
  } catch (err) {
    return toApiErrorResponse(err);
  }
}

export async function POST(request: Request) {
  let claim: BroadcastClaim | null = null;
  // From here on only an answer proves that no campaign was created.
  let handedOver = false;
  try {
    const ctx = await requireApiKey(request, 'broadcasts:send');

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body || typeof body !== 'object') {
      return fail('bad_request', 'Request body must be a JSON object', 400);
    }

    const key = readIdempotencyKey(
      request.headers.get('idempotency-key'),
      body.idempotency_key
    );

    const replyAssignee = body.reply_assignee_id;
    if (
      replyAssignee !== undefined &&
      replyAssignee !== null &&
      typeof replyAssignee !== 'string'
    ) {
      return fail(
        'bad_request',
        "'reply_assignee_id' must be a user id or null",
        400
      );
    }

    const templateName =
      typeof body.template_name === 'string' ? body.template_name : '';
    const recipients = (
      Array.isArray(body.recipients) ? body.recipients : []
    ).map((r, i) => ({
      to: typeof r?.to === 'string' ? r.to : '',
      params: readTemplateValues(r?.params, `recipients[${i}].params`),
    }));

    // A repeat is answered with the first campaign, whatever has changed.
    if (key !== null) {
      const claimed = await claimBroadcastKey(
        ctx.supabase,
        ctx,
        key,
        hashRequest(body)
      );
      if ('replay' in claimed) {
        // An answer stored before `reply_assignee_id` was carried has no
        // such field: nobody was named then (the field was not read).
        return ok({
          reply_assignee_id: null,
          ...claimed.replay,
          replayed: true,
        });
      }
      claim = claimed.claim;
    }
    const held = claim;

    const auditUserId = await resolveAuditUserId(ctx.supabase, ctx.accountId);

    const plan = await createBroadcast(
      ctx.supabase,
      ctx.accountId,
      auditUserId,
      {
        name: typeof body.name === 'string' ? body.name : null,
        templateName,
        templateLanguage:
          typeof body.template_language === 'string'
            ? body.template_language
            : null,
        recipients,
        flowId: typeof body.flow_id === 'string' ? body.flow_id : null,
        replyAssigneeId: replyAssignee ?? null,
        beforeCreate: held
          ? async () => {
              await held.handOver(null);
              handedOver = true;
            }
          : undefined,
      }
    );
    const answer: BroadcastAnswer = {
      broadcast_id: plan.broadcastId,
      status: 'sending',
      total_recipients: plan.planned.length,
      accepted: plan.planned.length,
      rejected: plan.rejected,
      reply_assignee_id: plan.replyAssigneeId ?? null,
    };
    await held?.settle({ state: 'sent', contactId: null, answer });

    // Fan out after the response is sent. Uses the same service-role
    // client — no request-scoped auth needed for the Meta calls or
    // the account-scoped row updates. Under the delivery lock, like every
    // other pass: the campaign is on the page from here on, and a Resume
    // clicked during the fan-out would send to the same people.
    const claimedAt = new Date();
    const claimed = await claimBroadcastDelivery(
      ctx.supabase,
      ctx.accountId,
      plan.broadcastId,
      claimedAt
    );
    if (claimed) {
      after(() =>
        runBroadcastPass(ctx.supabase, plan, claimedAt.toISOString())
      );
    } else {
      // Either a Resume already holds the lock and delivers, or the claim
      // failed and every row waits, pending, for one or for the cron,
      // which takes it up after half an hour. The broadcast
      // exists, so the answer is the same: an error here would have the
      // caller create it again.
      console.error(
        `[api/v1/broadcasts] ${plan.broadcastId}: delivery lock not taken; not delivered by this request`
      );
    }

    return ok(answer, 202);
  } catch (err) {
    if (claim) {
      const unsure =
        handedOver && !(err instanceof BroadcastError && err.refused);
      await claim.settle({ state: unsure ? 'unconfirmed' : 'failed' });
      if (unsure) {
        console.error('[api/v1/broadcasts] outcome unconfirmed:', err);
        return toApiErrorResponse(broadcastUnconfirmed());
      }
    }
    if (err instanceof BroadcastError) {
      return fail(err.code, err.message, err.status);
    }
    if (err instanceof ContactError) {
      return fail(
        err.status === 400 ? 'bad_request' : 'internal',
        err.message,
        err.status
      );
    }
    return toApiErrorResponse(err);
  }
}
