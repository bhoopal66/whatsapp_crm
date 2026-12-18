/**
 * In-memory per-key rate limiter.
 *
 * Fixed-window counter (not token bucket): every identifier gets a
 * fresh N-request budget each window. Simple, allocation-light, and
 * fine for a single-instance VPS — which is how forkers of this
 * template will usually deploy.
 *
 * Trade-off: a single Node process holds the Map, so horizontal scale
 * (multiple regions, multiple Hostinger nodes, Vercel serverless fan-
 * out) silently defeats the limit. If you scale beyond one instance,
 * swap the `check` implementation for Redis / Upstash / Cloudflare
 * Durable Objects keeping the same return shape. The call sites won't
 * change.
 *
 * Memory: entries are ~50 bytes each. With LIGHT_SWEEP below, expired
 * keys get cleared opportunistically on every ~1 000th call, so a
 * healthy instance stays in the low-MB range even with thousands of
 * distinct users. No background timer — works in serverless edge
 * runtimes that don't keep timers alive across requests.
 */

import { NextResponse } from 'next/server';

export interface RateLimitOptions {
  /** Max requests allowed in `windowMs`. */
  limit: number;
  /** Window size, milliseconds. */
  windowMs: number;
}

export interface RateLimitResult {
  success: boolean;
  /** Requests still allowed in the current window. */
  remaining: number;
  /** Unix ms when the bucket refills. */
  reset: number;
  limit: number;
}

interface Entry {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Entry>();

// Opportunistic cleanup. Running a sweep on every call would be
// quadratic; running it 1-in-N lets the Map self-drain without a
// background timer.
const LIGHT_SWEEP_EVERY = 1000;
let callsSinceSweep = 0;

function sweepExpired(now: number) {
  for (const [k, v] of buckets) {
    if (v.resetAt <= now) buckets.delete(k);
  }
}

export function checkRateLimit(
  key: string,
  { limit, windowMs }: RateLimitOptions
): RateLimitResult {
  const now = Date.now();

  callsSinceSweep += 1;
  if (callsSinceSweep >= LIGHT_SWEEP_EVERY) {
    callsSinceSweep = 0;
    sweepExpired(now);
  }

  const entry = buckets.get(key);

  if (!entry || entry.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return {
      success: true,
      remaining: limit - 1,
      reset: now + windowMs,
      limit,
    };
  }

  if (entry.count >= limit) {
    return { success: false, remaining: 0, reset: entry.resetAt, limit };
  }

  entry.count += 1;
  return {
    success: true,
    remaining: limit - entry.count,
    reset: entry.resetAt,
    limit,
  };
}

/**
 * The requests a key still has in its window, without consuming one. For
 * a caller that spends several at once and must know how many it may
 * before it spends any: read, decide and `checkRateLimit` with no `await`
 * in between, or another request can take them first.
 */
export function rateLimitRemaining(
  key: string,
  { limit }: RateLimitOptions
): number {
  const entry = buckets.get(key);
  if (!entry || entry.resetAt <= Date.now()) return limit;
  return Math.max(0, limit - entry.count);
}

/** Gives back requests that turned out to have done nothing. */
export function refundRateLimit(key: string, count: number): void {
  const entry = buckets.get(key);
  if (entry) entry.count = Math.max(0, entry.count - count);
}

/**
 * Standard 429 response with the headers clients expect (RFC 6585 +
 * draft-ietf-httpapi-ratelimit-headers). Callers just `return` this.
 */
export function rateLimitResponse(result: RateLimitResult): NextResponse {
  const retryAfterSec = Math.max(
    1,
    Math.ceil((result.reset - Date.now()) / 1000)
  );
  return NextResponse.json(
    {
      error: 'Rate limit exceeded',
      retry_after_seconds: retryAfterSec,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(retryAfterSec),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': String(result.remaining),
        'X-RateLimit-Reset': String(Math.ceil(result.reset / 1000)),
      },
    }
  );
}

/** Preconfigured budgets, tweak here not at call sites. */
export const RATE_LIMITS = {
  /** POST /api/morning-brief, per person: each rebuild can be a paid AI
   *  call over the person's chats. */
  morningBriefBuild: { limit: 3, windowMs: 10 * 60_000 },
  /** POST /api/call-trial/step, per workspace: each is a paid call to
   *  Together AI. The open page asks for three at a time. */
  callTrialStep: { limit: 120, windowMs: 60_000 },
  /** POST /api/copilot/message, per person: each can start a paid model
   *  run. */
  copilotMessage: { limit: 20, windowMs: 60_000 },
  /** Individual message send. 60/min per user = one per second
   *  sustained, comfortable for a live human typing. */
  send: { limit: 60, windowMs: 60_000 },
  /** Campaign passes (`/api/whatsapp/broadcast/[id]/resume`): one call
   *  works through many recipients on the server, and the page asks again
   *  while some are left. 5/min once cut campaigns short (issue #472);
   *  60/min per user bounds a script in a loop. */
  broadcast: { limit: 60, windowMs: 60_000 },
  /** POST /api/push/test, per person: each runs a delivery pass. */
  pushTest: { limit: 6, windowMs: 60_000 },
  /** POST /api/meetings/[id]/join, per person: each is a Cloudflare
   *  session, relay credentials and a seat. A flaky line rejoins often. */
  meetingJoin: { limit: 40, windowMs: 10 * 60_000 },
  /** POST /api/deal-rooms/[id]/transcript, per person. */
  dealRoomTranscript: { limit: 6, windowMs: 60 * 60_000 },
  /** POST /api/automations/engine, per workspace: each call may queue
   *  work in the cron that every workspace shares. */
  automationEngine: { limit: 60, windowMs: 60_000 },
  /** Reaction add/swap/remove. More permissive than send — users
   *  fidget with reactions and a single "swap" is actually two calls
   *  (remove + add) under the hood. */
  react: { limit: 120, windowMs: 60_000 },
  /** Deal-room sends into a customer's WhatsApp group, per person and
   *  room (a bank guest can post too), then per room: all of it leaves
   *  from the company number. */
  dealRoomSend: { limit: 30, windowMs: 60_000 },
  dealRoomTotal: { limit: 60, windowMs: 60_000 },
  /** People added to WhatsApp groups, per person adding and per number:
   *  WhatsApp restricts numbers that mass-add. */
  groupAddPerson: { limit: 60, windowMs: 3_600_000 },
  groupAddNumber: { limit: 120, windowMs: 3_600_000 },
  /** WhatsApp groups created on one number, per day. */
  groupCreateNumber: { limit: 10, windowMs: 86_400_000 },
  /** Case desk uploads, per person: each one stores a file. */
  deskUpload: { limit: 60, windowMs: 60_000 },
  /** Invitation peek (public, per-IP). 30/min lets a forwarded link
   *  retry a handful of times under flaky connectivity without
   *  enabling brute-force token enumeration. With 256-bit tokens the
   *  enumeration risk is theoretical; this is belt-and-braces. */
  invitationPeek: { limit: 30, windowMs: 60_000 },
  /** Invitation redeem (authed, per-IP+user). Tighter than peek —
   *  successful redemption mutates two profiles and an invite row, so
   *  the abuse surface is "spam join attempts." */
  invitationRedeem: { limit: 10, windowMs: 60_000 },
  /** Admin-only account / member-management actions: create/revoke
   *  invitation, rename account, change member role, remove member,
   *  transfer ownership. 30/min per user is comfortably above any
   *  realistic legitimate use (the Members tab is a clicks-only UI)
   *  while still bounding accidental abuse from a script run in a
   *  loop or a compromised admin session spamming role flips. */
  adminAction: { limit: 30, windowMs: 60_000 },
  // Changing one's own password. Per-user, ahead of the sign-in lockout
  // that counts the wrong ones.
  passwordChange: { limit: 10, windowMs: 60_000 },
  /** Click-to-call, per person: each one rings a real phone. 20/min is
   *  well above someone working a call list. */
  pbxDial: { limit: 20, windowMs: 60_000 },
  /** Public REST API (`/api/v1/*`), keyed per API key. 120/min ≈ 2
   *  req/s sustained — comfortable for a polling integration or an
   *  automation firing on inbound events, while bounding a runaway
   *  script. Counted in the shared edge store (`api.key` in
   *  lib/edge/ratelimit.ts, same numbers) by requireApiKey; this
   *  in-process bucket is only its fallback while that store is down. */
  publicApi: { limit: 120, windowMs: 60_000 },
  /** AI draft-reply generation, per user. 20/min is generous for an
   *  agent clicking "Draft with AI" while working a thread, and bounds
   *  spend on the account's own LLM key against an accidental
   *  hold-down / script. */
  aiDraft: { limit: 20, windowMs: 60_000 },
  /** AI draft-reply generation, per account. Caps the WHOLE team's
   *  draws on the one shared BYO provider key — without this, N agents
   *  each under their per-user limit could still stampede the account's
   *  key past the provider's own rate limit. 60/min ≈ three busy agents
   *  drafting flat-out. */
  aiDraftAccount: { limit: 60, windowMs: 60_000 },
  /** Inbox Translate, per user: every request to either translate
   *  route, cache hits included. A reading aid clicked message by
   *  message, so looser than drafting; it still stops a script from
   *  walking a thread's history. */
  aiTranslate: { limit: 60, windowMs: 60_000 },
  /** Inbox Translate, per account: checked only right before an LLM
   *  call (a cached translation spends nothing), so it caps the whole
   *  team's translation draws on the one shared BYO provider key. */
  aiTranslateAccount: { limit: 120, windowMs: 60_000 },
  /** Conversion chance (387), per user: each check is a few dozen
   *  OpenAI calls on the workspace's key, through the sidecar. */
  conversionCheck: { limit: 10, windowMs: 60_000 },
  /** Conversion chance, per account: the whole team's checks. */
  conversionCheckAccount: { limit: 30, windowMs: 60_000 },
  /** Voice-note library AI speech (OpenAI TTS), per user: a saved note
   *  or a personalised one spoken for one send. */
  voiceTts: { limit: 20, windowMs: 60_000 },
  /** The same, per account: one shared BYO key for the whole team. */
  voiceTtsAccount: { limit: 60, windowMs: 60_000 },
  /** AI auto-reply generation, per account. The per-conversation cap
   *  (`auto_reply_max_per_conversation`) bounds one thread; this bounds
   *  the whole account across threads, so a burst of inbound from many
   *  customers at once can't run the BYO key past the provider's limit
   *  or the owner's budget. 30/min is generous for organic inbound while
   *  capping a stampede; excess inbounds simply don't get an auto-reply
   *  (they still land in the inbox for a human). */
  aiAutoReplyAccount: { limit: 30, windowMs: 60_000 },
  /** TypeSafe's opt-out watch (lib/ai/typesafe-watch.ts), per account:
   *  one TypeSafe request per inbound the bot did not judge. A burst of
   *  campaign replies beyond it is not triaged (and not logged), so it
   *  cannot draw a TypeSafe 429 that would pause the checks the bot's
   *  own replies depend on. 60/min covers organic traffic. */
  typesafeWatchAccount: { limit: 60, windowMs: 60_000 },
  /** Smart insights on inbound customer messages (lib/insights/inbound.ts),
   *  per account. Off the reply path, so this caps spend: a message over
   *  it is simply not judged. */
  insightsAccount: { limit: 120, windowMs: 60_000 },
  /** Reminder suggestions (lib/reminders/suggest.ts), per account: one
   *  Jev request per chat message that names a future time. Display data
   *  off the reply path, so a message over it simply gets no chip. */
  reminderSuggestAccount: { limit: 60, windowMs: 60_000 },
  /** Knowledge-gap topics "Refresh" (POST /api/ai/knowledge/gaps/topics),
   *  per account: one recompute embeds every gap and asks Jev about up
   *  to 60 topics, and the daily cron already keeps them current, so a
   *  manual run once per 10 minutes is plenty. */
  kbGapRecompute: { limit: 1, windowMs: 600_000 },
  /** Message check before sending (POST /api/insights/compose-check),
   *  per user: one check per send attempt, so 30/min is well above a
   *  person typing and still caps the Jev spend of a stuck client. */
  composeCheckUser: { limit: 30, windowMs: 60_000 },
  /** "Suggest a tag" in the chat header (POST /api/insights/tag-suggest),
   *  per user: one Jev request per click. 20/min is far above a person
   *  working chats and bounds a held-down button or a script. */
  tagSuggestUser: { limit: 20, windowMs: 60_000 },
  /** "Test a message" in the Flow / Automation builders' meaning
   *  trigger (POST /api/insights/meaning-test), per user: one Jev
   *  request per click, so the same budget as a tag suggestion. */
  meaningTestUser: { limit: 20, windowMs: 60_000 },
  /** "Suggest a case" on a desk tray document
   *  (POST /api/desk/tray/[id]/suggest), per user: one Jev request per
   *  click, the same budget as a tag suggestion. */
  deskSuggestUser: { limit: 20, windowMs: 60_000 },
  /** Meeting notes Refresh (POST /api/notetaker/sessions/[id]/refresh),
   *  per user: each one calls the Vexa server, and while the notes keep
   *  failing each one writes them again with the AI. */
  notetakerRefresh: { limit: 6, windowMs: 60_000 },
  /** GET /api/server-monitor, per person: the Settings screen asks every
   *  15 seconds while it is open; room for a few tabs. */
  serverMonitor: { limit: 30, windowMs: 60_000 },
} as const;

/** Test-only helper. Clears the in-memory state so unit tests don't
 *  leak buckets across files. Not wired up in production code. */
export function __resetRateLimitForTests() {
  buckets.clear();
  callsSinceSweep = 0;
}
