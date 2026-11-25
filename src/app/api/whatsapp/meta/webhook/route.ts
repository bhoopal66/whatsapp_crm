import { NextResponse, after } from 'next/server';
import { createClient } from '@supabase/supabase-js';

import { decrypt } from '@/lib/whatsapp/encryption';
import { findConfigBySecret } from '@/lib/whatsapp/webhook-secret-lookup';
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature';
import { secretsMatch } from '@/lib/whatsapp/whapi-webhook-auth';
import { senderKeyOn } from '@/lib/edge/screen';
import {
  MAX_EVENTS_PER_CALLBACK,
  META_MAX_BODY_BYTES,
  readWebhookBody,
} from '@/lib/edge/webhook-body';
import {
  collectMetaStatuses,
  countMetaEvents,
  isMetaHealthWebhookField,
  isMetaWebhookShape,
  isWabaLevelWebhookField,
  isWabaLevelWebhookPayload,
  metaPhoneNumberIds,
  normalizeMetaWebhook,
  type RawMetaWebhookPayload,
} from '@/lib/whatsapp/meta-webhook';
import {
  countDroppedEvents,
  createDropTally,
} from '@/lib/whatsapp/meta-drop-tally';
import {
  recordGroupMessageCosts,
  recordMetaMessageCosts,
} from '@/lib/whatsapp/message-costs';
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
  type TemplateWebhookChange,
} from '@/lib/whatsapp/template-webhook';
import {
  handleStatusUpdate,
  processMessage,
} from '@/lib/whatsapp/inbound-pipeline';
import {
  groupMessages,
  groupRetryPauses,
  groupStatuses,
  handleGroupWebhook,
  isGroupChange,
  isGroupMessage,
  isGroupStatus,
  type GroupWebhookValue,
} from '@/lib/deal-rooms/webhook';
import {
  healthEventRecordArgs,
  ingestMetaHealth,
  numberStateSetArgs,
  templateHealthSetArgs,
  type HealthEvent,
} from '@/lib/whatsapp/meta-health/ingest';
import {
  isAlarmTransition,
  nextNumberState,
  numberStateFromRow,
  type NumberStateRow,
} from '@/lib/whatsapp/meta-health/state';
import { ringMetaNumberAlert } from '@/lib/whatsapp/meta-health/alert';
import type { NormalizedInboundMessage } from '@/lib/whatsapp/inbound';
import {
  awaitLater,
  runDeliveredEvents,
  type DeliveredEvent,
} from '@/lib/whatsapp/inbound-delivery';
import {
  inboundChannel,
  messagePayload,
  statusPayload,
} from '@/lib/whatsapp/inbound-events';
import {
  recordInboundEvents,
  type InboundEventKind,
} from '@/lib/whatsapp/webhook-inbox';
import { serverSupabaseUrl } from '@/lib/supabase/urls';
import {
  clientIp,
  confirmAccepted,
  releaseAccepted,
  RateLimiter,
  ReplayGuard,
  RpcRateStore,
  RpcSeenStore,
  screenWebhook,
  type ScreenCtx,
  type ScreenDecision,
  type ScreenEvent,
} from '@/lib/edge';

/**
 * Meta Cloud API webhook — the second inbound hub.
 *
 * The Whapi route (`/api/whatsapp/webhook`) is its sibling. They share
 * everything downstream via `lib/whatsapp/inbound-pipeline.ts` and
 * differ only in how a request is authenticated and how the account is
 * resolved, which really are different:
 *
 *   Whapi  a shared secret in the callback URL identifies the account;
 *          the payload's channel_id is only cross-checked afterwards,
 *          because the body is attacker-controlled and the secret is not.
 *
 *   Meta   the callback URL is configured once per APP and carries no
 *          per-account information at all. So the payload's
 *          `metadata.phone_number_id` selects the account, and the
 *          `X-Hub-Signature-256` HMAC over the raw body is what makes
 *          trusting it safe. Parsing before verifying is deliberate and
 *          confined to choosing which key to verify against — nothing
 *          acts on the payload until the signature has passed.
 *
 * Configure this URL in Meta → your App → WhatsApp → Configuration:
 *   https://<your-host>/api/whatsapp/meta/webhook
 * and subscribe at least the `messages` field (plus the four `group_*`
 * fields for deal rooms, whose traffic never reaches the 1:1 inbox).
 */

// Matches the Whapi route: inbound processing fans out to per-media
// downloads and mirror uploads, which needs headroom beyond the default.
export const maxDuration = 60;

// Lazy-initialized to avoid a build-time crash when env vars are missing.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null;
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      serverSupabaseUrl(),
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _adminClient;
}

// Edge screening (module 017a). The guard and the limiter keep nothing
// in memory — claims and counters live in migration 084's tables, shared
// by every instance — so one pair per process serves every request.
// Lazy for the same build-time reason as the client above.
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

// Callbacks for numbers not connected here, summarised per id rather
// than logged per POST (see `meta-drop-tally.ts`). Module-level so the
// tally spans requests in the long-lived standalone server.
const droppedCallbacks = createDropTally();

// Distinct phone numbers (and, apart, WABAs) one UNVERIFIED callback may
// have looked up. Meta batches a handful; a body naming more is checked
// against the app secrets first, and only a signed one goes on.
const MAX_UNVERIFIED_IDS = 20;
/** Ids per `in (...)` lookup of a signed callback naming more than that. */
const LOOKUP_CHUNK = 100;

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) {
    out.push(list.slice(i, i + size));
  }
  return out;
}

/**
 * GET — Meta's subscription handshake.
 *
 * Meta calls this once when the callback URL is saved in the App
 * dashboard, and refuses to enable the subscription unless the
 * `hub.challenge` is echoed back verbatim as plain text.
 *
 * The token to compare against has no phone number attached (the
 * handshake predates any message), so every connected Meta channel's
 * stored `verify_token` is tried, plus `META_VERIFY_TOKEN` for a
 * single-app self-host that would rather set it by environment.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge');

  if (mode !== 'subscribe' || !token || !challenge) {
    // Not a handshake — answer as a reachability probe. Reveals nothing.
    return NextResponse.json(
      {
        ok: true,
        provider: 'meta',
        message:
          'Taamul Connect Meta Cloud API webhook endpoint is reachable. Meta calls this with hub.mode=subscribe to verify.',
      },
      { status: 200 }
    );
  }

  if (await verifyTokenMatches(token)) {
    // MUST be the bare challenge as text/plain — a JSON wrapper fails
    // verification with no useful error in the App dashboard.
    return new Response(challenge, {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  console.warn(
    '[meta-webhook] handshake rejected: unrecognised hub.verify_token'
  );
  return NextResponse.json({ error: 'Verification failed' }, { status: 403 });
}

async function verifyTokenMatches(provided: string): Promise<boolean> {
  const fromEnv = process.env.META_VERIFY_TOKEN;
  if (fromEnv && secretsMatch(provided, fromEnv)) return true;
  // Indexed by hash per process: an anonymous flood of wrong tokens is
  // not a full read and decrypt per request.
  const { row } = await findConfigBySecret('meta', provided, supabaseAdmin);
  return row !== null;
}

/**
 * POST — the actual callback.
 *
 * Meta retries a non-200 with backoff and disables a subscription that
 * fails persistently, so this acknowledges fast and does the work in
 * `after()`, exactly as the Whapi route does. The same rule applies and
 * for the same reason (issue #301): work must be *awaited inside*
 * `after()`, never detached, or the runtime can freeze the function the
 * moment the response is sent and drop the callback mid-flight.
 */
export async function POST(request: Request) {
  // The signature is over the EXACT bytes Meta sent. Re-serialising a
  // parsed object changes key order and whitespace and will never match.
  const rawBody = await readWebhookBody(request, META_MAX_BODY_BYTES);
  if (rawBody === null) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }
  const signature = request.headers.get('x-hub-signature-256');

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  // Everything below reads the body before its signature is checked,
  // so a body of the wrong shape must stop here rather than throw (a
  // 500 per forged POST). 200: Meta never sends one, and there is
  // nothing in it to place.
  if (!isMetaWebhookShape(parsed)) {
    console.warn('[meta-webhook] callback is not a webhook payload; ignoring');
    return NextResponse.json({ status: 'ignored' }, { status: 200 });
  }
  const payload: RawMetaWebhookPayload = parsed;

  // Everything up to here, and everything below until a signature has
  // passed, is one walk over the payload: never one walk per id.
  const phoneNumberIds = metaPhoneNumberIds(payload);
  let checked: Promise<AppSignature> | null = null;
  const signed = () => (checked ??= signedByThisApp(rawBody, signature));
  if (
    phoneNumberIds.length > MAX_UNVERIFIED_IDS ||
    wabaIdsWith(payload, isWabaLevelWebhookField).length > MAX_UNVERIFIED_IDS
  ) {
    const verdict = await signed();
    // Our database, not their signature: Meta has to come back.
    if (verdict === 'unknown') return lookupFailed();
    if (verdict === 'unsigned') {
      console.warn(
        '[meta-webhook] unsigned callback names too many ids; ignoring'
      );
      return NextResponse.json({ status: 'ignored' }, { status: 200 });
    }
    if (countMetaEvents(payload) > MAX_EVENTS_PER_CALLBACK) return tooLarge();
  }

  // One POST can mix two concerns, and each half is looked up and
  // verified on its own terms against the same body. Template lifecycle
  // events (review result, quality, components) carry no phone number to
  // route on — they are WABA-level. `messages` changes are per number.
  // Neither half may short-circuit the other: returning after the
  // template half used to answer 200 for a batch whose customer
  // messages and receipts never ran, and Meta does not redeliver a 200.
  // The WABA half also takes the number/account health fields (188),
  // which record only: they never change what this POST answers.
  const template = isWabaLevelWebhookPayload(payload)
    ? await templateHalf(payload, rawBody, signature)
    : null;
  if (template?.lookupFailed) return lookupFailed();
  if (template?.tooLarge) return tooLarge();

  // One POST can batch several numbers (Meta groups by app). Each is
  // resolved to its own account, authenticated with its own key, and
  // processed as its own channel — filing everything under the first
  // number would put one account's customers in another's inbox.
  let phone: HalfResult | null = null;
  if (phoneNumberIds.length > 0) {
    phone = await phoneNumberHalf(
      payload,
      phoneNumberIds,
      rawBody,
      signature,
      clientIp(request.headers),
      signed
    );
    if (phone.lookupFailed) return lookupFailed();
    if (phone.tooLarge) return tooLarge();
  } else if (!template) {
    // No metadata.phone_number_id — nothing we can route. 200 so Meta
    // does not retry a payload we will never be able to place.
    console.warn(
      '[meta-webhook] callback carried no phone_number_id; ignoring'
    );
    return NextResponse.json({ status: 'ignored' }, { status: 200 });
  }

  // Messages first: they are what a customer is waiting on.
  const work = [phone?.work, template?.work].filter(
    (run): run is () => Promise<void> => run != null
  );
  // The health record runs last and is not counted in `work`: it is
  // watch-only, so it must not turn an 'ignored' answer into 'received'.
  const background = template?.healthWork
    ? [...work, template.healthWork]
    : work;
  if (background.length > 0) {
    after(async () => {
      for (const run of background) {
        try {
          await run();
        } catch (error) {
          console.error('[meta-webhook] processing failed:', error);
        }
      }
    });
  }

  // Another delivery holds a claim on one of these events and has not
  // finished with it: 503 so Meta redelivers once it has (then they are
  // duplicates) or its lease has lapsed (then they are processed). No
  // phone work was queued; a template half that verified was, and
  // replaying it is idempotent, as with the 401 below.
  if (phone?.inFlight) {
    return NextResponse.json({ error: 'Retry later' }, { status: 503 });
  }

  // 401 rather than a silent 200 so a misconfigured app secret shows up
  // loudly in Meta's delivery log instead of being eaten. Still 401 when
  // the OTHER half verified and its work is queued above: Meta retries
  // the whole body, and replaying it is idempotent (see `lookupFailed`).
  if (template?.unauthorized || phone?.unauthorized) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }
  return NextResponse.json(
    { status: work.length > 0 ? 'received' : 'ignored' },
    { status: 200 }
  );
}

/**
 * What one half of a callback — its template changes, or its
 * phone-number changes — came to once its lookups and signatures ran.
 * Nothing in it has run yet: POST queues `work` in `after()`.
 */
interface HalfResult {
  /** Verified work, or null when nothing in the half verified. */
  work: (() => Promise<void>) | null;
  /** It named a WABA or number connected here, and nothing verified. */
  unauthorized: boolean;
  /** The database could not say whether an id is connected here. */
  lookupFailed: boolean;
  /** Edge screening found an event claimed by a delivery in flight. */
  inFlight: boolean;
  /** It verified, and carries more events than one callback may. */
  tooLarge?: boolean;
  /**
   * The watch-only health record (188) for the verified WABAs. Never
   * part of `work`, never sets a flag above: it cannot change the answer.
   */
  healthWork?: (() => Promise<void>) | null;
}

const NOTHING_TO_DO: HalfResult = {
  work: null,
  unauthorized: false,
  lookupFailed: false,
  inFlight: false,
};

const LOOKUP_FAILED: HalfResult = {
  ...NOTHING_TO_DO,
  lookupFailed: true,
};

/**
 * 503 when the database could not say whether an id in the callback is
 * connected here. Treating the failure as "not connected" answered 200,
 * so a connected number's message or a template decision was dropped
 * and never redelivered. Meta retries a 5xx with backoff, and a replay
 * is idempotent: the `messages` upsert ignores duplicates, the status
 * ladder only moves forward, the cost ledger is ON CONFLICT DO NOTHING,
 * and template changes set absolute values. Nothing is queued first.
 */
function lookupFailed(): Response {
  return NextResponse.json({ error: 'Lookup failed' }, { status: 503 });
}

/** 413 for a verified callback past MAX_EVENTS_PER_CALLBACK (see there). */
function tooLarge(): Response {
  console.warn('[meta-webhook] refused a callback with too many events');
  return NextResponse.json({ error: 'Too many events' }, { status: 413 });
}

/**
 * The per-number half — `messages` changes and the Groups API's
 * `group_*` changes: every distinct `metadata.phone_number_id`,
 * resolved to its own account and verified with its own key.
 */
async function phoneNumberHalf(
  payload: RawMetaWebhookPayload,
  phoneNumberIds: string[],
  rawBody: string,
  signature: string | null,
  ip: string | undefined,
  signed: () => Promise<AppSignature>
): Promise<HalfResult> {
  // Every lookup first: one that fails part-way must not leave a tally
  // line calling an earlier, connected number "unconnected".
  const found: { phoneNumberId: string; config: MetaConfigRow | null }[] = [];
  if (phoneNumberIds.length > MAX_UNVERIFIED_IDS) {
    // Only a body signed by this app gets here with this many.
    const rows = await findMetaConfigsByPhoneNumberIds(phoneNumberIds);
    if (!rows) return LOOKUP_FAILED;
    for (const phoneNumberId of phoneNumberIds) {
      found.push({ phoneNumberId, config: rows.get(phoneNumberId) ?? null });
    }
  } else {
    for (const phoneNumberId of phoneNumberIds) {
      const lookup = await findMetaConfigByPhoneNumberId(phoneNumberId);
      if (lookup.failed) return LOOKUP_FAILED;
      found.push({ phoneNumberId, config: lookup.row });
    }
  }

  const verified: Array<{
    event: ReturnType<typeof normalizeMetaWebhook>;
    config: MetaConfigRow;
    rawStatuses: ReturnType<typeof collectMetaStatuses>[number]['status'][];
    /** Deal rooms: the number's group traffic, which `event` leaves out. */
    groups: GroupWebhookValue[];
  }> = [];
  let knownButUnverified = false;
  let tooMany: boolean | null = null;
  // One log line per request, however many ids it names.
  const notes: string[] = [];
  let dropped: ReturnType<typeof countDroppedEvents> | null = null;

  for (const { phoneNumberId, config } of found) {
    if (!config) {
      // Not ours (a shared app, or a number disconnected here). Skipped,
      // not failed: failing would make Meta retry forever and
      // eventually disable the subscription. Tallied rather than logged
      // per POST — one such number once filled most of the app log.
      dropped ??= countDroppedEvents(payload);
      const line = droppedCallbacks.record(phoneNumberId, {
        ...(dropped.get(phoneNumberId) ?? { messages: 0, statuses: 0 }),
        signed: (await signed()) === 'signed',
      });
      if (line) notes.push(line);
      continue;
    }

    // Now authenticate. The lookup above only chose which key to use;
    // the signature is what proves the payload. A stored per-account
    // secret wins over the environment so a multi-tenant install works.
    let appSecret: string | null = null;
    if (config.app_secret) {
      try {
        appSecret = decrypt(config.app_secret);
      } catch {
        appSecret = null;
      }
    }
    if (!verifyMetaWebhookSignature(rawBody, signature, appSecret)) {
      knownButUnverified = true;
      // First in the line: it is the one an operator has to act on.
      notes.unshift(
        `[meta-webhook] bad or missing signature for phone_number_id "${phoneNumberId}"`
      );
      continue;
    }

    tooMany ??= countMetaEvents(payload) > MAX_EVENTS_PER_CALLBACK;
    if (tooMany) return { ...NOTHING_TO_DO, tooLarge: true };
    verified.push({
      event: normalizeMetaWebhook(payload, phoneNumberId),
      config,
      // Raw receipts for the cost ledger. Kept apart from the
      // normalised event because `pricing` — what Meta bills on — is
      // Meta-only and has no place in the provider-neutral shape.
      rawStatuses: collectMetaStatuses(payload)
        .filter((s) => s.phoneNumberId === phoneNumberId)
        .map((s) => s.status),
      groups: groupValuesOf(payload, phoneNumberId),
    });
  }

  if (notes.length > 0) {
    console.warn(
      notes.length > 1
        ? `${notes[0]} (and ${notes.length - 1} more id(s) in this callback)`
        : notes[0]
    );
  }
  if (verified.length === 0) {
    return { ...NOTHING_TO_DO, unauthorized: knownButUnverified };
  }

  // Edge screening: ONE call for every verified number's events, since
  // per-number calls would count a batched POST several times against
  // the IP limit. Only verified events get here, and every key names its
  // number, so one tenant's callbacks can never claim another's events.
  const events: ScreenEvent[] = [];
  for (const { event, config, groups } of verified) {
    const number = config.phone_number_id;
    for (const status of event.statuses) {
      events.push({
        key: `status:${number}:${status.messageId}:${status.status}`,
        kind: 'status',
      });
    }
    for (const message of event.messages) {
      events.push({
        key: `msg:${number}:${message.id}`,
        senderKey: senderKeyOn(config.id, message.from || message.bsuid),
        kind: 'message',
      });
    }
    // Group messages share the key space: a wamid is one message.
    for (const message of groups.flatMap(screenedGroupMessages)) {
      events.push({
        key: `msg:${number}:${message.id}`,
        senderKey: senderKeyOn(
          config.id,
          typeof message.from === 'string' ? message.from : undefined
        ),
        kind: 'message',
      });
    }
  }
  const screen = await screenWebhook(edgeCtx(), { ip, events });
  if (screen.status === 503) {
    return { ...NOTHING_TO_DO, inFlight: true };
  }

  // One decision per event, in `events` order: walk the numbers again in
  // the same order to give each event back its outcome.
  const decisions = screen.decisions;
  let next = 0;
  let duplicates = 0;
  let ipLimited = 0;
  const skip = (outcome: ScreenDecision['outcome']) => {
    if (outcome === 'duplicate') duplicates++;
    else ipLimited++;
  };
  // What the queue records (migration 264), every number's in one call.
  // Deal-room messages are not queued.
  const queued: DeliveredEvent[] = [];
  const screened = verified.map(({ event, config, rawStatuses, groups }) => {
    const own: ScreenDecision[] = [];
    const queue = (
      decision: ScreenDecision,
      kind: InboundEventKind,
      payload: unknown
    ) =>
      queued.push({
        accountId: config.account_id,
        channel: config.id,
        provider: 'meta',
        eventKey: decision.key,
        kind,
        payload,
        config,
        decision,
      });
    const statuses: typeof event.statuses = [];
    for (const status of event.statuses) {
      const decision = decisions[next++];
      own.push(decision);
      // Statuses are never sender-limited: accepted, or skipped.
      if (decision.outcome === 'accept') {
        statuses.push(status);
        queue(decision, 'status', statusPayload(status));
      } else skip(decision.outcome);
    }
    const messages: NormalizedInboundMessage[] = [];
    const overLimit = new Set<NormalizedInboundMessage>();
    for (const message of event.messages) {
      const decision = decisions[next++];
      own.push(decision);
      if (decision.outcome === 'accept') {
        messages.push(message);
        queue(decision, 'message', messagePayload(message));
      } else if (decision.outcome === 'rate_limited') {
        // Never lost, never answered: into the inbox without fan-out.
        messages.push(message);
        overLimit.add(message);
        queue(decision, 'message', messagePayload(message, true));
      } else skip(decision.outcome);
    }
    // The handler has no fan-out to hold back, so a message over its
    // sender's limit is recorded like any other; nothing else is lost.
    const groupDecisions: ScreenDecision[] = [];
    const groupValues = groups.map((value) => {
      const kept: Record<string, unknown>[] = [];
      for (const message of screenedGroupMessages(value)) {
        const decision = decisions[next++];
        groupDecisions.push(decision);
        if (
          decision.outcome === 'accept' ||
          decision.outcome === 'rate_limited'
        )
          kept.push(message);
        else skip(decision.outcome);
      }
      return { ...value, messages: kept };
    });
    return {
      event: { ...event, statuses, messages },
      config,
      rawStatuses,
      overLimit,
      decisions: own,
      groups: groupValues,
      groupDecisions,
    };
  });

  // Durable before the 200: the automations cron retries what this
  // process does not finish.
  const record = await recordInboundEvents(queued);
  if (record.status === 'failed') {
    // Not stored, so not acked: Meta delivers again, and must not find its
    // own claims in the way.
    await releaseAccepted(edgeCtx(), decisions);
    return { ...NOTHING_TO_DO, inFlight: true };
  }

  return {
    ...NOTHING_TO_DO,
    work: async () => {
      if (duplicates + ipLimited > 0) {
        console.warn(
          `[meta-webhook] skipped ${duplicates} duplicate and ${ipLimited} IP-limited event(s)`
        );
      }
      const later: Promise<unknown>[] = [];
      // Every number's 1:1 events before any deal room or costing.
      if (record.status === 'recorded') {
        await runDeliveredEvents(edgeCtx(), record.events, later);
      }
      // Claims of work that threw are left to lapse with their lease
      // rather than confirmed: a claim is confirmed only once its event is
      // persisted, so a later redelivery is still processed.
      const persisted: ScreenDecision[] = [];
      const pauses = groupRetryPauses();
      for (const n of screened) {
        if (record.status === 'unavailable') {
          try {
            await processWithoutQueue(n.event, n.config, n.overLimit);
            persisted.push(...n.decisions);
          } catch (error) {
            console.error('[meta-webhook] processing failed:', error);
          }
        }
        // Deal rooms, apart from the 1:1 work so neither can cost the
        // other its events. A request over the IP limit processes
        // nothing, here as for costing.
        if (n.groups.length > 0 && ipLimited === 0) {
          try {
            const accessToken = decrypt(n.config.access_token);
            for (const value of n.groups) {
              await handleGroupWebhook({
                db: supabaseAdmin(),
                accountId: n.config.account_id,
                phoneNumberId: n.config.phone_number_id,
                accessToken,
                value,
                pauses,
              });
            }
            persisted.push(...n.groupDecisions);
          } catch (error) {
            console.error('[meta-webhook] group processing failed:', error);
          }
        }
        // Costing runs LAST and fails open (migration 051): a rate-card
        // problem must never cost an inbound message its fan-out, and a
        // thrown error here would only be logged anyway — the order is
        // what keeps the ledger from delaying the pipeline. It sees the
        // number's raw receipts, duplicates included (the ledger is ON
        // CONFLICT DO NOTHING), except in a request over the IP limit,
        // which processes nothing.
        if (n.rawStatuses.length > 0 && ipLimited === 0) {
          await recordMetaMessageCosts(supabaseAdmin(), {
            accountId: n.config.account_id,
            phoneNumberId: n.config.phone_number_id,
            statuses: n.rawStatuses,
          });
        }
        // Group sends are costed per delivered member (migration 100),
        // last and fail-open in the same way.
        const groupReceipts = n.groups.flatMap((v) => groupStatuses(v));
        if (groupReceipts.length > 0 && ipLimited === 0) {
          await recordGroupMessageCosts(supabaseAdmin(), {
            accountId: n.config.account_id,
            phoneNumberId: n.config.phone_number_id,
            statuses: groupReceipts,
          });
        }
      }
      await confirmAccepted(edgeCtx(), persisted);
      await awaitLater(later);
    },
  };
}

/**
 * A number's deal-room traffic, which `normalizeMetaWebhook` skips: its
 * `group_*` changes, and the group part of its `messages` changes —
 * messages carrying `group_id`, receipts with `recipient_type: 'group'`.
 */
function groupValuesOf(
  payload: RawMetaWebhookPayload,
  phoneNumberId: string
): GroupWebhookValue[] {
  const values: GroupWebhookValue[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (value?.metadata?.phone_number_id !== phoneNumberId) continue;
      if (isGroupChange(change)) {
        values.push({ ...value });
      } else if (!change.field || change.field === 'messages') {
        const messages = (value.messages ?? []).filter(isGroupMessage);
        const statuses = (value.statuses ?? []).filter(isGroupStatus);
        if (messages.length > 0 || statuses.length > 0) {
          values.push({ metadata: value.metadata, messages, statuses });
        }
      }
    }
  }
  return values;
}

/**
 * The group messages that are screened and handed over: those with an
 * id, which the handler needs too. Called once to build the screening
 * call and once to read its decisions back, so it must stay pure.
 */
function screenedGroupMessages(value: GroupWebhookValue) {
  return groupMessages(value).filter(
    (m): m is Record<string, unknown> & { id: string } =>
      typeof m.id === 'string' && m.id !== ''
  );
}

/**
 * Template lifecycle callbacks (approval, rejection, quality changes).
 *
 * These arrive on the same URL but carry no phone number. They are
 * WABA-level, and each `entry.id` is the WABA id, so that is what picks
 * the account: `entry.id` → the Meta `whatsapp_config` row(s) with that
 * `waba_id` → verify the HMAC with THAT row's app secret (or the
 * environment's, when the row stores none — the same rule as the
 * message path) → apply the entry's changes scoped to that row's
 * `account_id` only.
 *
 * This used to accept a signature from ANY stored app secret and then
 * update `message_templates` by `meta_template_id` across every
 * account — so an admin who controls their own app secret could sign a
 * forged callback that flipped another tenant's template status.
 * Fails closed for a WABA connected here: no entry verified → 401.
 */
async function templateHalf(
  payload: RawMetaWebhookPayload,
  rawBody: string,
  signature: string | null
): Promise<HalfResult> {
  // Only entries that carry a template change. In a mixed batch the
  // `messages` entry's WABA verifying must not pass for the template
  // half — that half answers for its own entries.
  // Template entries decide this half's answer exactly as before 188.
  // Entries carrying only health fields (188) ride the same lookup and
  // signature check, but are watch-only: they never answer 401 or 503.
  const templateWabaIds = wabaIdsWith(payload, isTemplateWebhookField);
  const wabaIds = [
    ...new Set([
      ...templateWabaIds,
      ...wabaIdsWith(payload, isMetaHealthWebhookField),
    ]),
  ];

  const rows: {
    id: string;
    account_id: string;
    waba_id: string | null;
    app_secret: string | null;
  }[] = [];
  // One read for any real callback; more only for a signed one (POST).
  for (const ids of chunks(wabaIds, LOOKUP_CHUNK)) {
    const { data, error } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id, account_id, waba_id, app_secret')
      .eq('provider', 'meta')
      .in('waba_id', ids);
    if (error) {
      // Not "no WABA connected here": that answer is a 200, and a
      // decision for the connected WABA would stay PENDING for good.
      console.error('[meta-webhook] template WABA lookup failed:', error);
      if (templateWabaIds.length === 0) return NOTHING_TO_DO;
      return LOOKUP_FAILED;
    }
    rows.push(
      ...((data ?? []) as typeof rows).filter(
        (row) => !!row.waba_id && ids.includes(row.waba_id)
      )
    );
  }

  // No WABA in this callback is connected here — a shared app, or a WABA
  // subscribed to this app for a number handled elsewhere. Acknowledge
  // and touch nothing, WITHOUT a signature check, exactly as the message
  // path skips an unknown phone_number_id. There is no stored secret to
  // check with, and falling back to META_APP_SECRET answered 401 on
  // installs that keep the secret on the row instead; Meta retries a
  // 401 and eventually disables the app's subscription — the one the
  // connected number's own messages arrive on.
  if (rows.length === 0) return NOTHING_TO_DO;

  // WABA id → accounts whose own secret verified this exact body.
  const verified = new Map<string, Set<string>>();
  // Every verified row, for the health record (which needs the row id).
  const healthTargets: HealthTarget[] = [];
  for (const row of rows) {
    if (!row.waba_id) continue;
    let secret: string | null = null; // null = fall back to META_APP_SECRET
    if (row.app_secret) {
      try {
        secret = decrypt(row.app_secret);
      } catch {
        secret = null;
      }
    }
    if (!verifyMetaWebhookSignature(rawBody, signature, secret)) continue;
    const accounts = verified.get(row.waba_id) ?? new Set<string>();
    accounts.add(row.account_id);
    verified.set(row.waba_id, accounts);
    healthTargets.push({
      wabaId: row.waba_id,
      accountId: row.account_id,
      configId: row.id,
    });
  }

  if (
    healthTargets.length > 0 &&
    countMetaEvents(payload) > MAX_EVENTS_PER_CALLBACK
  ) {
    return { ...NOTHING_TO_DO, tooLarge: true };
  }

  const healthWork =
    healthTargets.length > 0
      ? async () => {
          try {
            await recordMetaHealth(supabaseAdmin(), payload, healthTargets);
          } catch {
            console.error('[meta-webhook] health record failed');
          }
        }
      : null;

  // The answer, as before 188: only template WABAs connected here count.
  const templateRowsFound = rows.some(
    (row) => !!row.waba_id && templateWabaIds.includes(row.waba_id)
  );
  const templateVerified = templateWabaIds.some((waba) => verified.has(waba));
  if (!templateRowsFound) return { ...NOTHING_TO_DO, healthWork };
  if (!templateVerified) {
    console.warn(
      '[meta-webhook] template callback failed signature verification'
    );
    return { ...NOTHING_TO_DO, unauthorized: true, healthWork };
  }

  return {
    ...NOTHING_TO_DO,
    healthWork,
    work: async () => {
      for (const entry of payload.entry ?? []) {
        const accounts = verified.get(entry.id == null ? '' : String(entry.id));
        if (!accounts) continue;
        for (const change of entry.changes ?? []) {
          if (!change.field || !isTemplateWebhookField(change.field)) continue;
          for (const accountId of accounts) {
            try {
              await handleTemplateWebhookChange(
                change as TemplateWebhookChange,
                supabaseAdmin(),
                accountId
              );
            } catch (error) {
              console.error('[meta-webhook] template change failed:', error);
            }
          }
        }
      }
    },
  };
}

/** The distinct WABA ids of the entries carrying such a change. */
function wabaIdsWith(
  payload: RawMetaWebhookPayload,
  pick: (field: string) => boolean
): string[] {
  return [
    ...new Set(
      (payload.entry ?? [])
        .filter((entry) =>
          (entry.changes ?? []).some(
            (change) => !!change.field && pick(change.field)
          )
        )
        .map((entry) => (entry.id == null ? '' : String(entry.id)))
        .filter(Boolean)
    ),
  ];
}

/** A Meta row whose own app secret verified this body. */
interface HealthTarget {
  wabaId: string;
  accountId: string;
  configId: string;
}

/** CAS tries on meta_number_state: the first plus three retries. */
const NUMBER_STATE_TRIES = 4;

/**
 * Migration 188, WATCH-ONLY: record each health event of a verified
 * WABA, and on a new one (not a redelivery) move the template's health
 * and/or the number's state. Fail-open: every failure is one log line
 * with no Meta text (an error code at most), and nothing is thrown.
 */
async function recordMetaHealth(
  admin: ReturnType<typeof supabaseAdmin>,
  payload: RawMetaWebhookPayload,
  targets: HealthTarget[]
): Promise<void> {
  const { events, errors } = ingestMetaHealth(payload);
  if (errors.length > 0) {
    console.warn(
      `[meta-webhook] health: ${errors.length} change(s) unreadable, skipped`
    );
  }
  for (const target of targets) {
    for (const ingested of events) {
      if (ingested.event.wabaId !== target.wabaId) continue;
      try {
        const { data: isNew, error } = await admin.rpc(
          'meta_health_event_record',
          healthEventRecordArgs(target.accountId, target.configId, ingested)
        );
        if (error) {
          console.error(
            `[meta-webhook] health event record failed (${errorCode(error)})`
          );
          continue;
        }
        // false = a redelivery: its effects were applied the first time.
        if (isNew !== true) continue;

        const templateArgs = templateHealthSetArgs(
          target.accountId,
          ingested.event
        );
        if (templateArgs) {
          const { error: tError } = await admin.rpc(
            'meta_template_health_set',
            templateArgs
          );
          if (tError) {
            console.error(
              `[meta-webhook] template health write failed (${errorCode(tError)})`
            );
          }
        }
        if (isMetaHealthWebhookField(ingested.event.kind)) {
          await applyNumberState(admin, target, ingested.event);
        }
      } catch {
        console.error('[meta-webhook] health event failed');
      }
    }
  }
}

/** Compare-and-set on `meta_number_state.updated_at`; re-read on a lost race. */
async function applyNumberState(
  admin: ReturnType<typeof supabaseAdmin>,
  target: HealthTarget,
  ev: HealthEvent
): Promise<void> {
  for (let attempt = 0; attempt < NUMBER_STATE_TRIES; attempt++) {
    const { data: row, error } = await admin
      .from('meta_number_state')
      .select(
        'quality_rating, messaging_limit_tier, account_status, assessed_state, reasons, updated_at'
      )
      .eq('config_id', target.configId)
      .maybeSingle();
    if (error) {
      console.error(
        `[meta-webhook] number state read failed (${errorCode(error)})`
      );
      return;
    }
    const stored = (row ?? null) as
      (NumberStateRow & { updated_at: string }) | null;
    const prev = numberStateFromRow(stored);
    const step = nextNumberState(prev, ev);
    if (!step.changed) return;
    const { data: at, error: setError } = await admin.rpc(
      'meta_number_state_set',
      numberStateSetArgs(target.configId, stored?.updated_at ?? null, step.next)
    );
    if (setError) {
      console.error(
        `[meta-webhook] number state write failed (${errorCode(setError)})`
      );
      return;
    }
    // NULL: another writer got there first; re-read and apply on top.
    if (at == null) continue;

    const previous = stored ? prev.assessedState : null;
    if (isAlarmTransition(previous, step.next.assessedState)) {
      try {
        await ringMetaNumberAlert(admin, {
          accountId: target.accountId,
          configId: target.configId,
          previous,
          next: step.next.assessedState,
          reasons: step.next.reasons,
        });
      } catch {
        console.error('[meta-webhook] number health alert failed');
      }
    }
    return;
  }
  console.warn('[meta-webhook] number state kept losing its race; skipped');
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(code)
    ? code
    : 'unknown';
}

/**
 * Does this body verify against an app secret stored here (or
 * META_APP_SECRET)? Two callers. The drop tally: it tells whether a
 * callback for an unconnected number was delivered by THIS app — a WABA
 * subscribed to it — or by another app whose callback URL points here.
 * And POST, for a body naming more ids than an unverified one may have
 * looked up; `unknown` (the secrets could not all be read) is not
 * `unsigned` there. It proves no tenancy: each number still verifies with
 * its own key. Never throws.
 */
type AppSignature = 'signed' | 'unsigned' | 'unknown';

async function signedByThisApp(
  rawBody: string,
  signature: string | null
): Promise<AppSignature> {
  if (!signature) return 'unsigned';
  try {
    const secrets = new Set<string>();
    // The environment's is free: no read and no decrypt when it verifies.
    const own = process.env.META_APP_SECRET;
    if (own && verifyMetaWebhookSignature(rawBody, signature, own)) {
      return 'signed';
    }
    const { data, error } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('app_secret')
      .eq('provider', 'meta');
    if (error) return 'unknown';
    for (const row of (data ?? []) as { app_secret: string | null }[]) {
      if (!row.app_secret) continue;
      try {
        secrets.add(decrypt(row.app_secret));
      } catch {
        continue;
      }
    }
    // Only ever called WITH a secret: the verifier logs an error for
    // every call that has none, which would be a line per POST again.
    for (const secret of secrets) {
      if (verifyMetaWebhookSignature(rawBody, signature, secret)) {
        return 'signed';
      }
    }
    return 'unsigned';
  } catch (error) {
    console.error(
      '[meta-webhook] app-secret lookup for the tally failed:',
      error
    );
    return 'unknown';
  }
}

/**
 * The `whatsapp_config` row for a Meta number, as `select('*')` returns
 * it — credentials still ciphertext. Only the columns this route reads
 * are named; `toChannel` in `channels.ts` is the canonical decoder.
 */
interface MetaConfigRow {
  id: string;
  account_id: string;
  user_id: string;
  label: string | null;
  phone_number_id: string;
  waba_id: string | null;
  access_token: string;
  app_secret: string | null;
  verify_token: string | null;
  is_primary: boolean | null;
  mirror_inbound_media: boolean | null;
  status: string | null;
}

/**
 * Resolve the account from the number the message arrived on.
 *
 * `phone_number_id` is UNIQUE across the table (migration 013, kept by
 * 046), so this is an indexed single-row lookup — unlike the Whapi
 * route's secret scan, which has to decrypt every row because it
 * matches on ciphertext.
 */
async function findMetaConfigByPhoneNumberId(
  phoneNumberId: string
): Promise<{ row: MetaConfigRow | null; failed: boolean }> {
  const { data, error } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('*')
    .eq('provider', 'meta')
    .eq('phone_number_id', phoneNumberId)
    .maybeSingle();

  if (error) {
    // `failed`, not a null row: a null row means "not connected here",
    // which is answered 200 and tallied as a drop — for what may well
    // be the connected number.
    console.error('[meta-webhook] config lookup failed:', error);
    return { row: null, failed: true };
  }
  return { row: data, failed: false };
}

/** The connected rows among many ids (a signed callback); null = failed. */
async function findMetaConfigsByPhoneNumberIds(
  ids: string[]
): Promise<Map<string, MetaConfigRow> | null> {
  const rows = new Map<string, MetaConfigRow>();
  for (const chunk of chunks(ids, LOOKUP_CHUNK)) {
    const { data, error } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('*')
      .eq('provider', 'meta')
      .in('phone_number_id', chunk);
    if (error) {
      console.error('[meta-webhook] config lookup failed:', error);
      return null;
    }
    for (const row of (data ?? []) as MetaConfigRow[]) {
      rows.set(row.phone_number_id, row);
    }
  }
  return rows;
}

/**
 * Migration 264 is not applied: hand a verified event to the shared
 * pipeline in this callback, as before the queue existed. To be deleted
 * one release after 264.
 *
 * Everything past this point is identical to the Whapi path — contact
 * dedup, the idempotency boundary, the status ladder, Flows →
 * automations → AI auto-reply → outbound webhooks.
 */
async function processWithoutQueue(
  event: ReturnType<typeof normalizeMetaWebhook>,
  config: MetaConfigRow,
  // Messages over their sender's webhook rate limit.
  overLimit: ReadonlySet<NormalizedInboundMessage>
) {
  for (const status of event.statuses) {
    await handleStatusUpdate(status, config.account_id);
  }

  if (event.messages.length === 0) return;

  const channel = inboundChannel('meta', config);

  // Background work of each message (TypeSafe's watch), awaited once
  // the whole delivery is processed — still inside after().
  const later: Promise<unknown>[] = [];
  for (const message of event.messages) {
    await processMessage(
      message,
      config.account_id,
      config.user_id,
      channel,
      later,
      // Over the limit: persisted to the inbox, but nothing answers it.
      overLimit.has(message) ? { fanOut: false } : undefined
    );
  }
  await Promise.all(later);
}
