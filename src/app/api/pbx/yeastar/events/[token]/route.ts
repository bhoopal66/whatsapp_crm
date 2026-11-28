import crypto from 'node:crypto';
import { after } from 'next/server';

import { clientIp, RateLimiter, RpcRateStore } from '@/lib/edge';
import {
  MAX_YEASTAR_EVENTS,
  readWebhookBody,
  YEASTAR_MAX_BODY_BYTES,
} from '@/lib/edge/webhook-body';
import { pbxServiceDb } from '@/lib/pbx/admin';
import { loadPbxWebhookSecret, PbxConnectionError } from '@/lib/pbx/connection';
import { processStoredPbxEvent, storePbxEvents } from '@/lib/pbx/process';
import { verifyYeastarWebhookSignature } from '@/lib/pbx/yeastar/webhook';

// POST /api/pbx/yeastar/events/{token} — the Yeastar webhook push.
// No session: the path token finds the connection and X-Signature
// (HMAC of the raw body with the webhook secret) proves it; no secret
// stored is a refusal (fail closed). PBX_WEBHOOK_ALLOWED_IPS (comma
// list, read through EDGE_CLIENT_IP_HEADER) narrows the senders. The
// body is one event or an array. Every frame is stored before the answer
// (503 when one could not be, so it is not acknowledged and lost), and
// the stored ones are processed in order inside after(), awaited there.

export const maxDuration = 60;

const TOKEN = /^[A-Za-z0-9]{32,128}$/;
const SCOPE = 'webhook.pbx';
let limiter: RateLimiter | null = null;

const refuse = (status: number, error: string) =>
  Response.json({ error }, { status });

export async function POST(
  request: Request,
  context: { params: Promise<{ token: string }> }
) {
  const { token } = await context.params;
  if (!TOKEN.test(token)) return refuse(404, 'Not found');

  const allowed = process.env.PBX_WEBHOOK_ALLOWED_IPS?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed?.length) {
    const ip = clientIp(request.headers);
    if (!ip || !allowed.includes(ip)) return refuse(403, 'Forbidden');
  }

  const db = pbxServiceDb();
  limiter ??= new RateLimiter(new RpcRateStore(db), {
    [SCOPE]: { limit: 100, windowMs: 1000, failOpen: true },
  });
  const tokenKey = crypto.createHash('sha256').update(token).digest('hex');
  // The connection first, and the limiter only for one that exists: the
  // limiter keeps a row per key, so a caller naming a fresh token on every
  // request would otherwise write a row each time.
  const lookup = await db
    .from('pbx_connections')
    .select('id')
    .eq('webhook_path_token', token)
    .maybeSingle();
  if (lookup.error) return refuse(503, 'Temporarily unavailable');
  const connectionId = (lookup.data as { id: string } | null)?.id;
  if (!connectionId) return refuse(404, 'Not found');
  const rate = await limiter.check(SCOPE, tokenKey);
  // Over the limit: 200 and nothing processed. A webhook never answers
  // 429 (the sender would only retry sooner), so the push is dropped
  // here. Nothing replays it on its own: a lost call's record can be
  // imported afterwards with scripts/pbx-import-cdr.ts (docs/yeastar.md).
  if (!rate.allowed) return Response.json({ status: 'ignored' });

  let secret: string | null;
  try {
    secret = await loadPbxWebhookSecret(db, connectionId);
  } catch (err) {
    if (!(err instanceof PbxConnectionError)) {
      return refuse(503, 'Temporarily unavailable');
    }
    console.error(`[pbx] ${connectionId}: ${err.message}`);
    secret = null;
  }
  const rawBody = await readWebhookBody(request, YEASTAR_MAX_BODY_BYTES);
  if (rawBody === null) return refuse(413, 'Payload too large');
  if (
    !secret ||
    !verifyYeastarWebhookSignature(
      rawBody,
      request.headers.get('x-signature'),
      secret
    )
  ) {
    return refuse(401, 'Invalid signature');
  }

  let body: unknown = rawBody;
  try {
    body = JSON.parse(rawBody);
  } catch {
    // Kept as text: the processor records why it could not be read.
  }
  const events = Array.isArray(body) ? body : [body];
  if (events.length > MAX_YEASTAR_EVENTS) {
    return refuse(413, 'Too many events');
  }
  const receivedAt = new Date().toISOString();
  const { events: stored, lost } = await storePbxEvents(
    events.map((payload) => ({
      db,
      connectionId,
      payload,
      receivedAt,
      via: 'webhook',
    }))
  );
  if (stored.length) {
    after(async () => {
      for (const event of stored) {
        try {
          await processStoredPbxEvent(event);
        } catch (err) {
          console.error(`[pbx] ${connectionId}: event processing failed:`, err);
        }
      }
    });
  }
  if (lost) return refuse(503, 'Temporarily unavailable');
  return Response.json({ ok: true, received: events.length });
}
