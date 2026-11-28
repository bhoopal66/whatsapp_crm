import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { markOptedOut } from '@/lib/ai/opt-out';
import {
  confirmAccepted,
  RateLimiter,
  releaseAccepted,
  ReplayGuard,
  RpcRateStore,
  RpcSeenStore,
  screenWebhook,
  type ScreenCtx,
} from '@/lib/edge';
import { clientIp } from '@/lib/edge/client-ip';
import { smsWebhookConfig } from '@/lib/hr/automsg/sms-config';
import {
  ipAllowed,
  parseSmsWebhook,
  SMS_TOKEN_HEADER,
  verifySmsToken,
} from '@/lib/hr/automsg/sms-webhook';

// POST /api/sms/webhook — the Dinstar SMS gateway's push for HR automated
// messages (package release 032): delivery reports and incoming texts.
// No session and no signature (the gateway cannot sign): the source IP
// (when SMS_WEBHOOK_ALLOW_IPS is set) and the shared token prove the
// sender, both checked before anything is parsed or written. Off until
// SMS_WEBHOOK_SECRET and SMS_WORKSPACE_ID are set; until then every call
// answers 501 not_configured.
//
// The workspace is the configured SMS_WORKSPACE_ID, never anything in the
// payload. Ref ids are stored first, so a delivery report in the same push
// can find its message; then each status goes to migration 226's matcher
// (by user id with one, else by ref id or number); then each STOP opts its
// contact out of every channel, as an HR chat's STOP does
// (`lib/hr/agents/inbound.ts`). One item's failure never stops the others;
// a STOP that could not be recorded makes the answer 503.
//
// Edge screening (module 017a) once the token passes: the replay key is
// the sha256 of the raw body under the configured workspace, claimed
// before anything is written and confirmed only once the answer is a 200.
// The 503 for a lost STOP releases the claim, so the gateway's retry is
// processed rather than dropped as a duplicate (the opt-out would be lost
// for good). Over the webhook IP limit the answer is screenWebhook's 200
// with nothing written, never a 429.
//
// Never log the payload, a number, the token or the secret.

const MAX_BODY_BYTES = 256 * 1024;

const refuse = (status: number, error: string) =>
  Response.json({ error }, { status });

async function readCapped(
  request: Request,
  max: number
): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

// Claims and counters live in migration 084's tables, so one pair per
// process serves every request.
let _edgeCtx: ScreenCtx | null = null;
function edgeCtx(): ScreenCtx {
  if (!_edgeCtx) {
    const admin = supabaseAdmin();
    _edgeCtx = {
      replay: new ReplayGuard(new RpcSeenStore(admin)),
      limiter: new RateLimiter(new RpcRateStore(admin)),
    };
  }
  return _edgeCtx;
}

const STATUS_OUTCOMES: ReadonlySet<string> = new Set([
  'recorded',
  'unchanged',
  'failed_terminal',
  'unknown_message',
]);

export async function POST(request: Request) {
  const cfg = smsWebhookConfig();
  if (!cfg) return refuse(501, 'not_configured');

  if (!ipAllowed(clientIp(request.headers), cfg))
    return refuse(401, 'forbidden');
  const query = new URL(request.url).searchParams.get('token');
  if (!verifySmsToken(request.headers.get(SMS_TOKEN_HEADER), query, cfg))
    return refuse(401, 'invalid_token');

  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) return refuse(413, 'payload_too_large');
  const raw = await readCapped(request, MAX_BODY_BYTES);
  if (!raw) return refuse(413, 'payload_too_large');

  const screen = await screenWebhook(edgeCtx(), {
    ip: clientIp(request.headers),
    events: [
      {
        key: `sms:${cfg.accountId}:${createHash('sha256').update(raw).digest('hex')}`,
        kind: 'status',
      },
    ],
  });
  // Another delivery of this body holds a live claim: retry later.
  if (screen.status === 503) return refuse(503, 'retry_later');
  const outcome = screen.decisions[0]?.outcome;
  if (outcome !== 'accept')
    return Response.json({ ok: true, skipped: outcome });

  try {
    const res = await record(raw, cfg.accountId);
    if (res.ok) await confirmAccepted(edgeCtx(), screen.decisions);
    else await releaseAccepted(edgeCtx(), screen.decisions);
    return res;
  } catch (err) {
    await releaseAccepted(edgeCtx(), screen.decisions);
    throw err;
  }
}

async function record(raw: Uint8Array, accountId: string): Promise<Response> {
  const parsed = parseSmsWebhook(raw);
  const counts: Record<string, number> = {};
  const add = (k: string) => {
    counts[k] = (counts[k] ?? 0) + 1;
  };
  const db = supabaseAdmin();
  const p_account_id = accountId;

  for (const rf of parsed.refs) {
    try {
      const { data, error } = await db.rpc('hr_automsg_sms_ref_record', {
        p_account_id,
        p_user_id: rf.userId,
        p_number: rf.number,
        p_ref_id: rf.refId,
      });
      if (error) {
        console.error(`[sms-webhook] ref failed: ${error.code ?? 'error'}`);
        add('ref_error');
      } else if (data === 'conflict') add('ref_conflict');
    } catch {
      console.error('[sms-webhook] ref threw');
      add('ref_error');
    }
  }

  for (const st of parsed.statuses) {
    try {
      const at = st.at ? st.at.toISOString() : null;
      const { data, error } =
        st.userId !== null
          ? await db.rpc('hr_automsg_sms_delivery_record', {
              p_account_id,
              p_user_id: st.userId,
              p_number: st.number,
              p_state: st.state,
              p_at: at,
              p_reason: st.reason,
            })
          : await db.rpc('hr_automsg_sms_dlr_record', {
              p_account_id,
              p_ref_id: st.refId,
              p_number: st.number,
              p_state: st.state,
              p_at: at,
              p_reason: st.reason,
            });
      if (error) {
        console.error(`[sms-webhook] status failed: ${error.code ?? 'error'}`);
        add('status_error');
        continue;
      }
      add(
        typeof data === 'string' && STATUS_OUTCOMES.has(data)
          ? data
          : 'status_error'
      );
    } catch {
      console.error('[sms-webhook] status threw');
      add('status_error');
    }
  }

  for (const number of parsed.optOutNumbers) {
    try {
      const { data, error } = await db.rpc('hr_automsg_sms_contact', {
        p_account_id,
        p_number: number,
      });
      if (error) throw error;
      if (typeof data !== 'string' || data === '') {
        add('optout_not_found');
        continue;
      }
      // markOptedOut answers false for "already stamped" and for a failed
      // write alike; only the contact itself tells them apart.
      if (
        !(await markOptedOut(db, { accountId: p_account_id, contactId: data }))
      ) {
        const { data: c, error: readError } = await db
          .from('contacts')
          .select('opted_out_at')
          .eq('id', data)
          .eq('account_id', p_account_id)
          .maybeSingle();
        if (readError) throw readError;
        if (c && !c.opted_out_at) throw new Error('not stamped');
      }
      const { error: supersedeError } = await db.rpc('hr_agent_supersede', {
        p_account_id,
        p_contact_id: data,
      });
      if (supersedeError) throw supersedeError;
      add('optout_recorded');
    } catch {
      console.error('[sms-webhook] opt-out failed');
      add('optout_error');
    }
  }

  if (parsed.ignored > 0) counts.ignored = parsed.ignored;
  // An incoming text is not stored, so a STOP lost here is lost for good:
  // ask the gateway to push again. Every step above is idempotent.
  if (counts.optout_error)
    return Response.json({ error: 'optout_failed', counts }, { status: 503 });
  return Response.json({ ok: true, counts });
}
