/**
 * OpenWA WhatsApp gateway helpers.
 *
 * OpenWA is a self-hosted, unofficial gateway (whatsapp-web.js engine)
 * that runs beside the CRM. Like Whapi it rides a linked device — a
 * number still in the WhatsApp app — so there is no 24-hour window, no
 * template registry and real ban risk. Unlike Whapi it is one gateway
 * serving many numbers, so a call names two things:
 *
 *  * **the session** (`sessionId`, stored in `phone_number_id`) — the
 *    connected number. Every route this client uses lives under
 *    `/api/sessions/{sessionId}`.
 *  * **the key** (`apiKey`, the decrypted `access_token`) — an operator
 *    key scoped to that one session. A key used outside its scope is a
 *    403, never another tenant's number.
 *
 * Same idioms as `whapi-api.ts`: one options object per call, one error
 * class carrying `status`/`code` plus capability getters, and a network
 * failure surfaced as a synthetic 503 so callers have one type to catch.
 *
 * Contract: OpenWA v0.25.0 `openapi.json` / `docs/06-api-specification.md`.
 */

import { createHash, randomUUID } from 'node:crypto';

import type { MessageTemplate } from '@/types';

import { renderTemplateBody } from './template-body';
import { publicSupabaseUrl } from '@/lib/supabase/urls';
import {
  fetchPublicUrl,
  isDeliverableUrl,
  UnsafeUrlError,
  type Resolver,
} from '@/lib/webhooks/ssrf';
import { readCapped } from '@/lib/media/capped-body';

// ============================================================
// Configuration (read at call time, never at module load, so a test or
// a restarted process sees the current environment)
// ============================================================

/** The gateway's origin; REST lives under `/api`. */
export function openwaBaseUrl(): string {
  return (process.env.OPENWA_URL || 'http://127.0.0.1:2785').replace(
    /(?<!\/)\/+$/,
    ''
  );
}

/**
 * The admin key, for provisioning sessions and their scoped keys only.
 * Sends never use it: a send carries the number's own scoped key, so a
 * leaked row cannot drive any other number on the gateway.
 */
export function openwaAdminApiKey(): string | null {
  return process.env.OPENWA_API_KEY || null;
}

/**
 * The CRM origin as the gateway reaches it. OpenWA runs in docker and
 * the CRM on the host, hence `host.docker.internal` by default rather
 * than the public site URL.
 */
export function openwaWebhookBaseUrl(): string {
  return (
    process.env.OPENWA_WEBHOOK_BASE_URL || 'http://host.docker.internal:3000'
  ).replace(/(?<!\/)\/+$/, '');
}

/** Per-request ceiling; a hung engine page must not pin a route. */
export const OPENWA_TIMEOUT_MS = 30_000;

// ============================================================
// Errors
// ============================================================

/**
 * A failed OpenWA call. `status` is the HTTP status, `code` OpenWA's
 * string error code when it sent one (`SEND_PACING_LIMITED`,
 * `ENGINE_PAGE_ERROR`, …), `retryAfterSeconds` the pacing governor's
 * hint (or a `Retry-After` header).
 *
 * `route` says what the URL addressed, because a 404 means different
 * things: on a session route the session is gone (the number was
 * removed from the gateway), on a message route only that message is.
 */
export class OpenWAError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryAfterSeconds: number | null;
  readonly route: 'session' | 'message';

  constructor(
    message: string,
    status: number,
    opts: {
      code?: string | null;
      retryAfterSeconds?: number | null;
      route?: 'session' | 'message';
    } = {}
  ) {
    super(message);
    this.name = 'OpenWAError';
    this.status = status;
    this.code = opts.code ?? null;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
    this.route = opts.route ?? 'session';
  }

  /** 401 bad/missing key; 403 key outside its session scope or IP list. */
  get isAuthError(): boolean {
    return this.status === 401 || this.status === 403;
  }

  /** The session itself does not exist on the gateway. */
  get isSessionNotFound(): boolean {
    return (
      this.status === 404 && this.route === 'session' && !this.isMessageNotFound
    );
  }

  /** The phone no longer has the message quoted or reacted to. */
  get isMessageNotFound(): boolean {
    return this.status === 404 && /^Message .* not found\b/.test(this.message);
  }

  /**
   * The engine exists but cannot send yet (409), or the session is not
   * ready / the gateway is unreachable (503, also our synthetic network
   * error). Retryable; says nothing about whether the number is linked.
   */
  get isNotReady(): boolean {
    // Not an Idempotency-Key 409: that send may have gone out.
    if (this.isIdempotencyOutcomeUnknown) return false;
    return this.status === 409 || this.status === 503;
  }

  /**
   * The session cannot send and the request was refused before it reached
   * WhatsApp: no engine runs for it (400), it is not linked or still
   * starting (409), or WhatsApp Web is reloading its page. Read off the
   * gateway's words, as its other 409s say the message may have gone out
   * and its other 400s belong to one recipient.
   */
  get isSessionNotConnected(): boolean {
    if (this.status === 400) {
      return /^Session .* is not active\b/.test(this.message);
    }
    return (
      this.status === 409 &&
      (this.code === 'ENGINE_PAGE_RELOADING' ||
        this.message.startsWith('Session is not connected'))
    );
  }

  /** The gateway says a send cut short may have gone out (a 409). */
  get mayHaveBeenSent(): boolean {
    return /may (or may not )?have been sent/.test(this.message);
  }

  /**
   * The gateway cannot say whether the send under this `Idempotency-Key`
   * went out: another request with the key is still running (409
   * IDEMPOTENCY_KEY_IN_PROGRESS) or the first one was cut short (409
   * IDEMPOTENCY_OUTCOME_UNKNOWN). Unconfirmed, like a timeout.
   */
  get isIdempotencyOutcomeUnknown(): boolean {
    return (
      this.status === 409 &&
      (this.code === 'IDEMPOTENCY_KEY_IN_PROGRESS' ||
        this.code === 'IDEMPOTENCY_OUTCOME_UNKNOWN')
    );
  }

  /**
   * 422 IDEMPOTENCY_KEY_REUSED: the key already carried this logical send
   * (with a body that differs, e.g. a re-signed media link), so it went
   * out once and the gateway refused to send it again.
   */
  get isIdempotencyKeyReused(): boolean {
    return this.status === 422 && this.code === 'IDEMPOTENCY_KEY_REUSED';
  }

  /**
   * The send pacing governor refused: the number's daily allowance, its
   * cold-reachout cap, or the failure breaker. Number-wide, so the next
   * send from the same number fails the same way.
   */
  get isPacingLimited(): boolean {
    return this.status === 429 && this.code === 'SEND_PACING_LIMITED';
  }

  /**
   * The gateway's own request limit, which all numbers share: per route 10 a
   * second, 100 a minute and 1,000 an hour. It says nothing about the chat or
   * the number asked for, and every other call on that route is refused too
   * until `retryAfterSeconds` have passed.
   */
  get isThrottled(): boolean {
    return (
      this.status === 429 &&
      this.code === null &&
      this.message.startsWith('ThrottlerException')
    );
  }

  /** The engine has no such feature (501). */
  get isNotSupported(): boolean {
    return this.status === 501;
  }

  /**
   * WhatsApp knows no account under the number written to. Read off the
   * gateway's words, as the 400 has no code: WhatsApp Web's, then the
   * Baileys engine's. WhatsApp Web can, rarely, answer so for a number on
   * WhatsApp that this session never wrote with (whatsapp-web.js#3834).
   */
  get isRecipientUnknown(): boolean {
    return (
      this.status === 400 &&
      /^WhatsApp (could not resolve the recipient|reports recipient .* is not registered)\b/.test(
        this.message
      )
    );
  }
}

interface OpenWAErrorBody {
  statusCode?: number;
  /** NestJS validation errors arrive as an array of messages. */
  message?: string | string[];
  code?: string;
  retryAfterSeconds?: number;
}

async function readOpenWAError(
  response: Response,
  route: 'session' | 'message'
): Promise<OpenWAError> {
  let message = `OpenWA API error: ${response.status}`;
  let code: string | null = null;
  let retryAfterSeconds: number | null = null;
  try {
    const data = (await response.json()) as OpenWAErrorBody;
    if (Array.isArray(data.message)) message = data.message.join('; ');
    else if (data.message) message = data.message;
    if (typeof data.code === 'string') code = data.code;
    if (typeof data.retryAfterSeconds === 'number') {
      retryAfterSeconds = data.retryAfterSeconds;
    }
  } catch {
    // Not JSON (a proxy page, an empty 504) — keep the fallback.
  }
  if (retryAfterSeconds === null) {
    // A missing header is null, not 0: nothing is known about the wait.
    const header = response.headers.get('retry-after');
    const seconds = header === null ? NaN : Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) retryAfterSeconds = seconds;
  }
  return new OpenWAError(message, response.status, {
    code,
    retryAfterSeconds,
    route,
  });
}

// ============================================================
// The gateway's request limit
// ============================================================

/** Asks again at most this often, and only for a limit this short. */
const THROTTLE_RETRIES = 3;
const THROTTLE_WAIT_MAX_SECONDS = 2;

/**
 * How long to wait before repeating a call OpenWA's own request limiter
 * refused, or null when the answer stands.
 *
 * The gateway takes 10 requests a second per route from one caller, and
 * the CRM is one caller for every number: the health sweep asked for all
 * of them at once, so the numbers past the tenth were refused on every
 * tick and their status was never checked. The limiter is a guard that
 * runs before any handler, so a refused call did nothing and repeating a
 * send cannot send it twice.
 *
 * The pacing governor's 429 carries a code (the number's daily allowance),
 * and the per-minute and per-hour limits a longer wait: both stand.
 */
function throttleWaitMs(err: OpenWAError): number | null {
  if (!err.isThrottled || err.retryAfterSeconds === null) return null;
  const seconds = Math.max(err.retryAfterSeconds, 1);
  if (seconds > THROTTLE_WAIT_MAX_SECONDS) return null;
  // Calls refused together must not come back together.
  return seconds * 1_000 + Math.random() * 500;
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// ============================================================
// Transport
// ============================================================

interface OpenWARequestArgs {
  apiKey: string;
  sessionId: string;
  /** Under `/api/sessions/{sessionId}`, starting with `/` (or empty). */
  path: string;
  /**
   * A gateway-wide route (`/api/sessions`, `/api/auth/api-keys/…`) used
   * instead of `sessionId` + `path`: provisioning calls address no
   * session yet, or the key registry.
   */
  apiPath?: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  timeoutMs?: number;
  route?: 'session' | 'message';
  /**
   * Sent as `Idempotency-Key`. One value for every attempt of the call,
   * so a repeated send is answered with the first one's result instead
   * of reaching the customer again.
   */
  idempotencyKey?: string;
}

function sessionUrl(sessionId: string, path: string): string {
  return `${openwaBaseUrl()}/api/sessions/${encodeURIComponent(sessionId)}${path}`;
}

/** Single choke point: key header, JSON, timeout, uniform error mapping. */
export async function openwaRequest<T>(args: OpenWARequestArgs): Promise<T> {
  const {
    apiKey,
    sessionId,
    path,
    method = 'GET',
    body,
    timeoutMs,
    route = 'session',
    apiPath,
    idempotencyKey,
  } = args;

  // Refused before any request, so a retry can never double-send.
  if (!apiKey) throw new OpenWAError('Missing OpenWA API key.', 401);
  if (!apiPath && !sessionId) {
    throw new OpenWAError('Missing OpenWA session id.', 404);
  }

  const headers: Record<string, string> = {
    'X-API-Key': apiKey,
    Accept: 'application/json',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  // A caller's own limit is for the whole call, with the waits for a
  // gateway that is throttling us.
  const began = Date.now();
  let limitMs = timeoutMs ?? OPENWA_TIMEOUT_MS;
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      const url = apiPath
        ? `${openwaBaseUrl()}${apiPath}`
        : sessionUrl(sessionId, path);
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(limitMs),
      });
    } catch (err) {
      // DNS, refused socket, timeout. A 5xx leaves a send's outcome unknown;
      // the cause tells `isDefiniteSendRefusal` which of them it was.
      const reason = err instanceof Error ? err.message : String(err);
      const failed = new OpenWAError(`OpenWA request failed: ${reason}`, 503, {
        route,
      });
      // Tells our own 503 from the gateway's, and a refused connection from a
      // timeout (`neverConnected`).
      failed.cause = err;
      throw failed;
    }

    if (!response.ok) {
      const failed = await readOpenWAError(response, route);
      const ms = attempt < THROTTLE_RETRIES ? throttleWaitMs(failed) : null;
      if (ms === null) throw failed;
      if (timeoutMs !== undefined) {
        // Whole milliseconds: AbortSignal.timeout refuses a fraction, and
        // the wait has one.
        limitMs = Math.floor(timeoutMs - (Date.now() - began) - ms);
        if (limitMs < 1) throw failed;
      }
      await wait(ms);
      continue;
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
}

// ============================================================
// Recipients
// ============================================================

/**
 * Whatever the CRM stores for a contact → an OpenWA chat id.
 *
 * The CRM stores E.164 with a `+`; OpenWA (whatsapp-web.js) addresses a
 * 1:1 chat as `<digits>@c.us`. A Whapi-style `@s.whatsapp.net` id is
 * the same person under another suffix; any other full id (`@g.us`,
 * `@lid`) passes through untouched.
 */
export function toOpenWAChatId(phoneOrChatId: string): string {
  const value = String(phoneOrChatId).trim();
  if (value.endsWith('@s.whatsapp.net')) {
    return `${value.split('@')[0].replace(/\D/g, '')}@c.us`;
  }
  if (value.includes('@')) return value;
  return `${value.replace(/\D/g, '')}@c.us`;
}

// ============================================================
// Sends
// ============================================================

export interface OpenWASendResult {
  /** WhatsApp's message id — persisted as `messages.message_id`. */
  messageId: string;
}

interface OpenWASentBody {
  messageId?: string;
  timestamp?: number;
}

function readMessageId(data: OpenWASentBody | undefined, context: string) {
  if (!data?.messageId) {
    // The send went out; only the id is missing. 502, not a 4xx, so no
    // retry treats it as safe to repeat.
    throw new OpenWAError(
      `OpenWA accepted the ${context} but returned no message id.`,
      502
    );
  }
  return data.messageId;
}

interface Credentials {
  /** The session-scoped operator key. */
  apiKey: string;
  sessionId: string;
}

interface SendIdempotency {
  /**
   * Stable for one logical send (the caller's own dedupe key), so a retry
   * of it carries the same `Idempotency-Key`. Without one, the key is
   * minted once per call and only that call's own retries share it.
   */
  idempotencyKey?: string;
}

/**
 * The `Idempotency-Key` for one send to one chat: 1-255 visible ASCII, as
 * the gateway requires. The chat is part of it because a phone-number
 * variant tried after a refused one is another request, which the
 * gateway would otherwise answer IDEMPOTENCY_KEY_REUSED.
 */
export function openwaSendKey(
  idempotencyKey: string | undefined,
  chatId: string
): string {
  const base = idempotencyKey || randomUUID();
  return `crm-${createHash('sha256').update(`${base}\n${chatId}`).digest('hex')}`;
}

export interface SendTextMessageArgs extends Credentials, SendIdempotency {
  to: string;
  text: string;
  quotedMessageId?: string | null;
  linkPreview?: boolean;
  /** @mentioned numbers (digits), each written in `text` as `@<digits>`. */
  mentions?: readonly string[];
}

/** A plain text message. No service window: this is a phone-app number. */
export async function sendTextMessage(
  args: SendTextMessageArgs
): Promise<OpenWASendResult> {
  const { apiKey, sessionId, to, text, quotedMessageId, linkPreview } = args;
  const chatId = toOpenWAChatId(to);
  const body: Record<string, unknown> = { chatId, text };
  if (quotedMessageId) body.quotedMessageId = quotedMessageId;
  if (linkPreview !== undefined) body.linkPreview = linkPreview;
  if (args.mentions?.length) body.mentions = args.mentions.map(toOpenWAChatId);

  const data = await openwaRequest<OpenWASentBody>({
    apiKey,
    sessionId,
    path: '/messages/send-text',
    method: 'POST',
    body,
    idempotencyKey: openwaSendKey(args.idempotencyKey, chatId),
  });
  return { messageId: readMessageId(data, 'text message') };
}

export type MediaKind =
  'image' | 'video' | 'document' | 'audio' | 'voice' | 'sticker';

export interface SendMediaMessageArgs extends Credentials, SendIdempotency {
  to: string;
  kind: MediaKind;
  /** Public URL the gateway fetches, or a `data:` base64 string. */
  link: string;
  caption?: string;
  filename?: string;
  mimeType?: string;
  quotedMessageId?: string | null;
  /** Name resolution for the link check; tests only, as in `safeFetch`. */
  resolve?: Resolver;
}

/**
 * Throws a 400 `OpenWAError` unless the OpenWA gateway may fetch `link`.
 *
 * Whapi and Meta fetch a media link from their own clouds; OpenWA runs
 * beside the app and fetches it from THIS host, then delivers the bytes
 * on WhatsApp. An agent's `media_url` (and a broadcast's, automation's,
 * flow's or template header's link) would otherwise make our server read
 * `https://127.0.0.1:…`, an RFC 1918 host or the cloud metadata address
 * and send the answer to a number the sender controls.
 *
 * So the link must be https and resolve only to public addresses
 * (`isDeliverableUrl`). Our own storage URL (public, or the signed link
 * `gatewayMediaLink` makes of it) passes unchecked, as
 * `isAcceptableMediaUrl` lets the public one: on a self-hosted install that host may
 * well resolve to a private address, and every attachment lives there.
 * A `data:` link is bytes, not a fetch, and never reaches this check.
 *
 * Known gap: this vets the name now, and the gateway resolves it again
 * when it fetches, so a TTL-0 record (DNS rebinding) or a public URL that
 * redirects inward is not stopped here. OpenWA's own media guard (always
 * on; it pins the address and refuses redirects, and skips only the hosts
 * in its `SSRF_ALLOWED_HOSTS`) is the layer that covers those; closing
 * them on our side
 * would mean downloading the bytes and sending them as base64.
 */
export async function assertGatewayFetchableUrl(
  link: string,
  opts: { resolve?: Resolver; publicStorageBase?: string } = {}
): Promise<void> {
  const refuse = (): never => {
    throw new OpenWAError(
      'Media link refused: it must be a public https address.',
      400,
      { route: 'message' }
    );
  };
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return refuse();
  }
  if (url.username || url.password) return refuse();
  const base = (opts.publicStorageBase ?? publicSupabaseUrl() ?? '').replace(
    /(?<!\/)\/+$/,
    ''
  );
  if (
    base &&
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    (url.href.startsWith(`${base}/storage/v1/object/public/`) ||
      url.href.startsWith(`${base}/storage/v1/object/sign/`)) &&
    // An encoded slash, backslash or dot survives URL normalisation, and
    // a proxy that decodes it could walk out of the storage prefix.
    !/%(2f|5c|2e)/i.test(url.pathname)
  ) {
    return;
  }
  if (url.protocol !== 'https:') return refuse();
  if (!(await isDeliverableUrl(url.href, { resolve: opts.resolve }))) {
    return refuse();
  }
}

/**
 * Image, video, document, audio, voice note or sticker.
 *
 * Each kind is its own endpoint with the same FLAT body. A voice note is
 * `send-audio` with `ptt: true` — the microphone bubble with a waveform
 * the inbox's recorder wants; OpenWA defaults its mimetype to OGG/Opus.
 */
export async function sendMediaMessage(
  args: SendMediaMessageArgs
): Promise<OpenWASendResult> {
  const {
    apiKey,
    sessionId,
    to,
    kind,
    link,
    caption,
    filename,
    mimeType,
    quotedMessageId,
    resolve,
  } = args;
  if (!link) throw new OpenWAError('sendMediaMessage requires a link.', 400);

  const body: Record<string, unknown> = { chatId: toOpenWAChatId(to) };
  const dataUrl = /^data:([^;,]+)?;base64,([\s\S]*)$/.exec(link);
  if (dataUrl) {
    body.base64 = dataUrl[2];
    if (dataUrl[1]) body.mimetype = dataUrl[1];
  } else {
    await assertGatewayFetchableUrl(link, { resolve });
    body.url = link;
  }
  if (mimeType) body.mimetype = mimeType;
  // OpenWA accepts a caption on audio but does not keep it; send it
  // only where the recipient sees it, as the Whapi client does.
  if (
    caption &&
    (kind === 'image' || kind === 'video' || kind === 'document')
  ) {
    body.caption = caption;
  }
  if (kind === 'document' && filename) body.filename = filename;
  if (kind === 'voice') body.ptt = true;
  if (quotedMessageId) body.quotedMessageId = quotedMessageId;

  const endpoint = kind === 'voice' ? 'audio' : kind;
  const data = await openwaRequest<OpenWASentBody>({
    apiKey,
    sessionId,
    path: `/messages/send-${endpoint}`,
    method: 'POST',
    body,
    idempotencyKey: openwaSendKey(args.idempotencyKey, body.chatId as string),
  });
  return { messageId: readMessageId(data, `${kind} message`) };
}

export interface SendReactionMessageArgs extends Credentials {
  /** The chat the target message is in (OpenWA needs it). */
  to: string;
  targetMessageId: string;
  /** Single emoji, or an empty string to remove an existing reaction. */
  emoji: string;
}

/**
 * React to a message. A reaction is state on the target, not a new
 * bubble, and OpenWA answers `{ success }` with no id, so the target id
 * is returned as the stable handle (as the Whapi client does).
 */
export async function sendReactionMessage(
  args: SendReactionMessageArgs
): Promise<OpenWASendResult> {
  const { apiKey, sessionId, to, targetMessageId, emoji } = args;
  if (!targetMessageId) {
    throw new OpenWAError(
      'sendReactionMessage requires a targetMessageId.',
      400
    );
  }
  const data = await openwaRequest<{ success?: boolean }>({
    apiKey,
    sessionId,
    path: '/messages/react',
    method: 'POST',
    body: { chatId: toOpenWAChatId(to), messageId: targetMessageId, emoji },
  });
  if (data?.success === false) {
    throw new OpenWAError('OpenWA did not apply the reaction.', 502);
  }
  return { messageId: targetMessageId };
}

// ============================================================
// Interactive messages — plain-text fallback
// ============================================================

/**
 * The engine has no reply buttons or list messages, so both are sent as
 * text: the body, then the options numbered from 1, header and footer
 * kept. The customer answers by typing a number or the option's title;
 * the inbound side, not this client, maps that reply back to an id.
 */
export function renderOptionsText(parts: {
  headerText?: string;
  bodyText: string;
  footerText?: string;
  options: Array<{ title: string; description?: string; section?: string }>;
}): string {
  const lines: string[] = [];
  let section: string | undefined;
  parts.options.forEach((option, i) => {
    if (option.section && option.section !== section) {
      section = option.section;
      lines.push(`*${section}*`);
    }
    lines.push(
      option.description
        ? `${i + 1}. ${option.title} — ${option.description}`
        : `${i + 1}. ${option.title}`
    );
  });
  return [parts.headerText, parts.bodyText, lines.join('\n'), parts.footerText]
    .filter((p): p is string => Boolean(p))
    .join('\n\n');
}

export interface InteractiveButton {
  id: string;
  title: string;
}

export interface SendInteractiveButtonsArgs
  extends Credentials, SendIdempotency {
  to: string;
  bodyText: string;
  headerText?: string;
  footerText?: string;
  buttons: InteractiveButton[];
  quotedMessageId?: string | null;
}

export async function sendInteractiveButtons(
  args: SendInteractiveButtonsArgs
): Promise<OpenWASendResult> {
  const { bodyText, headerText, footerText, buttons, ...rest } = args;
  if (!bodyText) {
    throw new OpenWAError('Interactive message requires bodyText.', 400);
  }
  if (buttons.length < 1) {
    throw new OpenWAError('Interactive message requires a button.', 400);
  }
  return sendTextMessage({
    ...rest,
    text: renderOptionsText({
      headerText,
      bodyText,
      footerText,
      options: buttons.map((b) => ({ title: b.title })),
    }),
  });
}

export interface InteractiveListSection {
  title?: string;
  rows: Array<{ id: string; title: string; description?: string }>;
}

export interface SendInteractiveListArgs extends Credentials, SendIdempotency {
  to: string;
  bodyText: string;
  /** Unused: a text message has no tap-to-expand button to label. */
  buttonLabel: string;
  headerText?: string;
  footerText?: string;
  sections: InteractiveListSection[];
  quotedMessageId?: string | null;
}

export async function sendInteractiveList(
  args: SendInteractiveListArgs
): Promise<OpenWASendResult> {
  // `buttonLabel` is taken out so it is not sent; a text has no button.
  const { bodyText, headerText, footerText, sections, buttonLabel, ...rest } =
    args;
  void buttonLabel;
  const options = sections.flatMap((s) =>
    s.rows.map((r) => ({
      title: r.title,
      description: r.description,
      section: s.title,
    }))
  );
  if (!bodyText) {
    throw new OpenWAError('Interactive message requires bodyText.', 400);
  }
  if (options.length < 1) {
    throw new OpenWAError('Interactive list requires a row.', 400);
  }
  return sendTextMessage({
    ...rest,
    text: renderOptionsText({ headerText, bodyText, footerText, options }),
  });
}

// ============================================================
// Templates — rendered locally, like Whapi
// ============================================================

export interface SendTemplateMessageArgs extends Credentials, SendIdempotency {
  to: string;
  template: MessageTemplate;
  bodyParams?: string[];
  headerMediaUrl?: string | null;
  quotedMessageId?: string | null;
}

/** A template's QUICK_REPLY button titles (CTA buttons have no text form). */
function quickReplyTitles(template: MessageTemplate): string[] {
  if (!Array.isArray(template.buttons)) return [];
  const titles: string[] = [];
  for (const entry of template.buttons) {
    if (!entry || typeof entry !== 'object') continue;
    const b = entry as { type?: string; text?: string; title?: string };
    if ((b.type || 'QUICK_REPLY').toUpperCase() !== 'QUICK_REPLY') continue;
    const title = b.text || b.title;
    if (title) titles.push(title);
  }
  return titles;
}

/**
 * Send a `message_templates` row. There is no registry and no approval
 * here, the same as Whapi: the row is rendered (`renderTemplateBody`) and
 * posted as an ordinary message — a captioned attachment for a media
 * header, else text. Quick replies become numbered options, as with
 * `sendInteractiveButtons`.
 */
export async function sendTemplateMessage(
  args: SendTemplateMessageArgs
): Promise<OpenWASendResult> {
  const {
    template,
    bodyParams = [],
    headerMediaUrl,
    quotedMessageId,
    ...creds
  } = args;
  const renderedBody = renderTemplateBody(template.body_text || '', bodyParams);
  const options = quickReplyTitles(template).map((title) => ({ title }));

  const mediaKind =
    template.header_type === 'image' ||
    template.header_type === 'video' ||
    template.header_type === 'document'
      ? template.header_type
      : null;
  const link = mediaKind ? headerMediaUrl || template.header_content : null;

  const text = renderOptionsText({
    headerText:
      !link && template.header_type === 'text'
        ? template.header_content || undefined
        : undefined,
    bodyText: renderedBody,
    footerText: template.footer_text || undefined,
    options,
  });

  if (mediaKind && link) {
    return sendMediaMessage({
      ...creds,
      kind: mediaKind,
      link,
      caption: text || undefined,
      quotedMessageId,
    });
  }
  if (mediaKind) {
    console.warn(
      `[openwa] template "${template.name}" declares a ${mediaKind} header but has no URL; sending as text.`
    );
  }
  return sendTextMessage({ ...creds, text, quotedMessageId });
}

// ============================================================
// Session, contacts, media
// ============================================================

export type OpenWASessionStatus =
  | 'created'
  | 'initializing'
  | 'qr_ready'
  | 'authenticating'
  | 'ready'
  | 'disconnected'
  | 'action_required'
  | 'failed';

export interface OpenWASession {
  id: string;
  /** OpenWA's own word; only `ready` can send. */
  status: string;
  /** Digits of the linked number; null while nothing is linked. */
  phone: string | null;
  pushName: string | null;
  /** WhatsApp's restriction on the account, as OpenWA reports it. */
  restriction: unknown;
}

interface OpenWASessionBody {
  id?: string;
  status?: string;
  phone?: string | null;
  pushName?: string | null;
  restriction?: unknown;
}

/** One session as the gateway sends it → `OpenWASession`. */
function toOpenWASession(
  data: OpenWASessionBody | null | undefined,
  fallbackId: string
): OpenWASession {
  const phone = (data?.phone ?? '').replace(/\D/g, '');
  return {
    id: data?.id ?? fallbackId,
    status: data?.status ?? 'unknown',
    phone: phone || null,
    pushName: data?.pushName ?? null,
    restriction: data?.restriction ?? null,
  };
}

export async function getSession(
  args: Credentials & { timeoutMs?: number }
): Promise<OpenWASession> {
  const data = await openwaRequest<OpenWASessionBody>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: '',
    timeoutMs: args.timeoutMs,
  });
  return toOpenWASession(data, args.sessionId);
}

/**
 * The most sessions one list answers with: the gateway's own cap on
 * `limit`. A list this long may not hold every session.
 */
export const OPENWA_SESSION_LIST_LIMIT = 1000;

/**
 * Every session on the gateway, newest first, mapped as `getSession`
 * maps one (an item without an id reads as id ''). Needs the admin key.
 */
export async function listSessions(args: {
  apiKey: string;
  timeoutMs?: number;
}): Promise<OpenWASession[]> {
  const data = await openwaRequest<unknown>({
    apiKey: args.apiKey,
    sessionId: '',
    path: '',
    apiPath: `/api/sessions?limit=${OPENWA_SESSION_LIST_LIMIT}`,
    timeoutMs: args.timeoutMs,
  });
  if (!Array.isArray(data)) {
    throw new OpenWAError('OpenWA sent no session list.', 502);
  }
  return data.map((item: OpenWASessionBody | null) =>
    toOpenWASession(item, '')
  );
}

/**
 * A contact's profile picture URL, or null for "none / hidden" — both
 * are answers. An engine that could not find out answers 503, which
 * throws, so a caller can tell a transient failure from absence.
 */
export async function getContactProfilePicture(
  args: Credentials & { contactId: string; timeoutMs?: number }
): Promise<string | null> {
  const data = await openwaRequest<{ url?: string | null }>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: `/contacts/${encodeURIComponent(toOpenWAChatId(args.contactId))}/profile-picture`,
    timeoutMs: args.timeoutMs,
  });
  return data?.url || null;
}

// ============================================================
// Phone history (the personal-number import)
// ============================================================

/** One entry of `GET /chats`, as the history import reads it. */
export interface OpenWAChatSummary {
  /** `…@c.us`, `…@lid`, `…@g.us`, … */
  id: string;
  name: string | null;
  /** 'individual' | 'group' | 'channel' | 'status' | 'broadcast' | 'unknown'. */
  kind: string;
  isGroup: boolean;
  /** Unix seconds of the last activity; null when the engine gave none. */
  timestamp: number | null;
}

/**
 * One page of the number's chats, newest first. The gateway pages by
 * `offset` (1-1000 per page); a short page is the last one.
 */
export async function listChats(
  args: Credentials & { limit?: number; offset?: number; timeoutMs?: number }
): Promise<OpenWAChatSummary[]> {
  const query = new URLSearchParams({ limit: String(args.limit ?? 1000) });
  if (args.offset) query.set('offset', String(args.offset));
  const data = await openwaRequest<unknown>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: `/chats?${query}`,
    timeoutMs: args.timeoutMs,
  });
  if (!Array.isArray(data)) return [];
  return data
    .filter(
      (c): c is Record<string, unknown> =>
        !!c && typeof c === 'object' && typeof c.id === 'string' && !!c.id
    )
    .map((c) => ({
      id: c.id as string,
      name: typeof c.name === 'string' && c.name ? c.name : null,
      kind: typeof c.kind === 'string' ? c.kind : 'unknown',
      isGroup: c.isGroup === true,
      timestamp:
        typeof c.timestamp === 'number' && Number.isFinite(c.timestamp)
          ? c.timestamp
          : null,
    }));
}

/** One message of a chat's live history (`GET …/history`). */
export interface OpenWAHistoryMessage {
  id: string;
  from?: string;
  to?: string;
  chatId?: string;
  /** The text, or a media message's caption; '' when none. */
  body?: string;
  type?: string;
  /** Unix seconds (UTC). */
  timestamp?: number;
  fromMe?: boolean;
  isGroup?: boolean;
  kind?: string;
  /**
   * A group message's sender, as on live traffic (the gateway maps
   * history with the live mapper): `<phone>@c.us` or `<lid>@lid`.
   */
  author?: string;
  /** MSISDN digits for an `@lid` sender, or null. */
  senderPhone?: string | null;
  /** The sender's saved name and push name, when the engine knows them. */
  contact?: { name?: string; pushName?: string } | null;
  location?: { description?: string; address?: string } | null;
  poll?: { name?: string } | null;
  /**
   * Only with `includeMedia`. The bytes come inline as base64 until one
   * call has inlined 25 MiB; past that a file is `omitted` with no data.
   */
  media?: OpenWAHistoryMedia | null;
}

/** A history message's attachment, as `includeMedia` returns it. */
export interface OpenWAHistoryMedia {
  mimetype: string;
  filename?: string;
  /** Base64. Absent when `omitted`. */
  data?: string;
  omitted?: boolean;
  sizeBytes?: number;
}

/**
 * A chat's history read live from the phone, oldest first. `deep`
 * raises the gateway's ceiling from 100 to 2000 and carries no media.
 * There is no cursor: one call returns the newest `limit` messages.
 * Slow on a long chat, so the caller sets `timeoutMs`; a timeout only
 * stops our wait (503 like any network failure), not the gateway's read.
 * `includeMedia` inlines the attachments (at most 100 messages); the
 * gateway turns media off under `deep`, so the two are never combined.
 */
export async function getChatHistory(
  args: Credentials & {
    chatId: string;
    limit: number;
    deep?: boolean;
    includeMedia?: boolean;
    timeoutMs?: number;
  }
): Promise<OpenWAHistoryMessage[]> {
  if (args.deep && args.includeMedia) {
    throw new Error('A deep history read carries no media.');
  }
  const query = new URLSearchParams({ limit: String(args.limit) });
  if (args.deep) query.set('deep', 'true');
  if (args.includeMedia) query.set('includeMedia', 'true');
  const data = await openwaRequest<unknown>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: `/messages/${encodeURIComponent(args.chatId)}/history?${query}`,
    timeoutMs: args.timeoutMs,
  });
  if (!Array.isArray(data)) return [];
  return data.filter(
    (m): m is OpenWAHistoryMessage =>
      !!m && typeof m === 'object' && typeof m.id === 'string' && !!m.id
  );
}

/**
 * The phone number (digits) behind a contact id such as an `@lid`, or
 * null when the engine cannot map it — an answer, not a failure.
 */
export async function getContactPhone(
  args: Credentials & { contactId: string; timeoutMs?: number }
): Promise<string | null> {
  const data = await openwaRequest<{ phone?: string | null }>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: `/contacts/${encodeURIComponent(args.contactId)}/phone`,
    timeoutMs: args.timeoutMs,
  });
  const phone = (data?.phone ?? '').replace(/\D/g, '');
  return phone || null;
}

/**
 * The hidden id (`<digits>@lid`) WhatsApp holds for a phone number, or null
 * when it holds none. For the linked number itself: about anybody else it can
 * put a query to WhatsApp.
 */
export async function getContactLid(
  args: Credentials & { phone: string; timeoutMs?: number }
): Promise<string | null> {
  const data = await openwaRequest<{ lid?: string | null }>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: `/contacts/${encodeURIComponent(args.phone)}/lid`,
    timeoutMs: args.timeoutMs,
  });
  return data?.lid || null;
}

/**
 * OpenWA serves a message's stored media by (chat, message), not by a
 * media id, so the neutral `mediaId` for an OpenWA attachment is the
 * pair joined by `/` — neither half contains one.
 */
export function toOpenWAMediaId(chatId: string, messageId: string): string {
  return `${chatId}/${messageId}`;
}

/**
 * The download URL for a stored attachment. No request is made: the
 * route answers the bytes themselves, so MIME type and size come from
 * the download (`downloadMedia`).
 */
export function getMediaUrl(args: { sessionId: string; mediaId: string }): {
  url: string;
  mimeType: string;
  fileSize: number | null;
} {
  const slash = args.mediaId.indexOf('/');
  if (slash <= 0 || slash === args.mediaId.length - 1) {
    throw new OpenWAError(`Not an OpenWA media id: ${args.mediaId}`, 400, {
      route: 'message',
    });
  }
  const chatId = args.mediaId.slice(0, slash);
  const messageId = args.mediaId.slice(slash + 1);
  return {
    url: sessionUrl(
      args.sessionId,
      `/messages/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}/media`
    ),
    mimeType: 'application/octet-stream',
    fileSize: null,
  };
}

/**
 * True for a URL the session key may be presented to: a message-media
 * path of THIS session on the configured gateway origin. Not the whole
 * gateway, for the reason `isWhapiMediaHost` gives: a forwarded
 * message's `media_url` is sender-controlled, and trusting any gateway
 * path would let one read the session's configuration back out.
 */
export function isOpenWAMediaUrl(url: URL, sessionId: string): boolean {
  let base: URL;
  try {
    base = new URL(openwaBaseUrl());
  } catch {
    return false;
  }
  if (url.origin !== base.origin || url.username || url.password) return false;
  const prefix = `${base.pathname.replace(/(?<!\/)\/+$/, '')}/api/sessions/${encodeURIComponent(sessionId)}/messages/`;
  return url.pathname.startsWith(prefix) && url.pathname.endsWith('/media');
}

export type DownloadMediaArgs = Credentials & {
  downloadUrl: string;
  /** Past this many bytes the body is left unread (`BodyTooLargeError`). */
  maxBytes: number;
  /** Replaces the default timeout, for a body that is streamed on. */
  signal?: AbortSignal;
};

/**
 * Ask for media bytes (the body is unread). The key goes only to this session's media route on
 * the gateway (which is a loopback address, so it must be trusted past
 * the SSRF guard); any other URL is fetched without it, through the
 * guard, every redirect hop re-checked.
 */
export async function openMedia(args: DownloadMediaArgs): Promise<Response> {
  const { apiKey, sessionId, downloadUrl, maxBytes } = args;
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetchPublicUrl(
        downloadUrl,
        { signal: args.signal ?? AbortSignal.timeout(OPENWA_TIMEOUT_MS) },
        {
          maxDecodedBytes: maxBytes,
          isTrusted: (url) => isOpenWAMediaUrl(url, sessionId),
          trustedHeaders: { 'X-API-Key': apiKey },
        }
      );
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        throw new OpenWAError(`Media download refused: ${err.message}`, 400, {
          route: 'message',
        });
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new OpenWAError(`OpenWA media download failed: ${reason}`, 503, {
        route: 'message',
      });
    }
    if (response.ok) return response;

    // Only the gateway's own limiter is waited for: a burst of attachments
    // passes its ten a second. Another host's 429 stands.
    if (
      response.status === 429 &&
      URL.canParse(downloadUrl) &&
      isOpenWAMediaUrl(new URL(downloadUrl), sessionId)
    ) {
      const refusal = await readOpenWAError(response, 'message');
      const ms = attempt < THROTTLE_RETRIES ? throttleWaitMs(refusal) : null;
      if (ms !== null) {
        await wait(ms);
        continue;
      }
      // Its own words, so that a caller can tell it from a file that is gone.
      if (refusal.isThrottled) throw refusal;
    } else {
      await response.body?.cancel().catch(() => {});
    }
    throw new OpenWAError(
      `Media download failed: ${response.status}`,
      response.status,
      { route: 'message' }
    );
  }
}

/** Media bytes, at most `maxBytes` of them. */
export async function downloadMedia(
  args: DownloadMediaArgs
): Promise<{ buffer: Buffer; contentType: string }> {
  const response = await openMedia(args);
  return {
    buffer: await readCapped(response, args.maxBytes),
    contentType:
      response.headers.get('content-type') || 'application/octet-stream',
  };
}

// ============================================================
// Provisioning (admin key only)
//
// Connecting a number: create a session, mint an operator key scoped to
// it, point its webhook at the CRM, start it, then show its QR until the
// phone links. The admin key never leaves the server and is never
// stored; the row keeps only the scoped key.
// ============================================================

/** The scoped key's name, so a disconnect can find it again. */
export function scopedKeyName(sessionId: string): string {
  return `wacrm-${sessionId}`;
}

export async function createSession(args: {
  adminKey: string;
  name: string;
  timeoutMs?: number;
}): Promise<{ id: string; status: string }> {
  const data = await openwaRequest<{ id?: string; status?: string }>({
    apiKey: args.adminKey,
    sessionId: '',
    path: '',
    apiPath: '/api/sessions',
    method: 'POST',
    body: { name: args.name },
    timeoutMs: args.timeoutMs,
  });
  if (!data?.id) {
    throw new OpenWAError('OpenWA created the session but sent no id.', 502);
  }
  return { id: data.id, status: data.status ?? 'created' };
}

/**
 * Start (or restart) a session's engine. Needs OPERATOR: the admin key on
 * create, the session's own scoped key on "Scan again". The gateway
 * answers once the session shows a code or is linked, or its engine gave
 * up (after two minutes on ours), and our giving up does not stop it.
 * `timeoutMs` defaults to 60 s.
 */
export async function startSession(args: {
  apiKey: string;
  sessionId: string;
  timeoutMs?: number;
}): Promise<void> {
  await openwaRequest<unknown>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: '/start',
    method: 'POST',
    timeoutMs: args.timeoutMs ?? 60_000,
  });
}

/**
 * A call that got no answer in time: our limit ran out, or the gateway's
 * did (its 504, "auth timeout" from a start). What it asked for may still
 * happen. Not a gateway that cannot be reached, which is the same 503
 * with another cause.
 */
export function isOpenWATimeout(err: unknown): boolean {
  if (!(err instanceof OpenWAError)) return false;
  return (
    err.status === 504 ||
    (err.cause instanceof Error && err.cause.name === 'TimeoutError')
  );
}

/**
 * The gateway's 500: its browser did not come up, or could not open
 * WhatsApp's page. That can be over a moment later (2026-12-16: Chrome's
 * ERR_CERT_VERIFIER_CHANGED, once in about 40 starts).
 */
export function isOpenWAStartFailure(err: unknown): boolean {
  return err instanceof OpenWAError && err.status === 500;
}

/**
 * OpenWA's 400 for a start already under way ("Session is already
 * starting / started"): a start is running, which is what the caller
 * wanted. Its other 400 ("Maximum concurrent sessions reached") is a
 * failure and does not match.
 */
export function isOpenWAStartUnderWay(err: unknown): boolean {
  return (
    err instanceof OpenWAError &&
    err.status === 400 &&
    /\balready (starting|started)\b/i.test(err.message)
  );
}

/**
 * Stop a session's engine: its browser closes and the gateway's own
 * reconnect loop is cancelled. Needs OPERATOR (the admin key, or the
 * session's own scoped key). The session itself stays, reading
 * `disconnected`, and stays down (across gateway restarts too) until a
 * `startSession`. A 502 `SESSION_STOP_INCOMPLETE` stopped it locally but
 * could not finish the engine teardown; the status still settles to
 * `disconnected` and a retry is safe.
 */
export async function stopSession(args: {
  apiKey: string;
  sessionId: string;
  timeoutMs?: number;
}): Promise<void> {
  await openwaRequest<unknown>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: '/stop',
    method: 'POST',
    timeoutMs: args.timeoutMs,
  });
}

export async function getQr(args: {
  apiKey: string;
  sessionId: string;
}): Promise<{ qrCode: string | null; status: string }> {
  const data = await openwaRequest<{ qrCode?: string; status?: string }>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: '/qr',
  });
  // Only an image data URL is passed on: it goes straight into an <img>.
  const qr = data?.qrCode ?? '';
  return {
    qrCode: qr.startsWith('data:image/') ? qr : null,
    status: data?.status ?? 'unknown',
  };
}

export async function logoutSession(args: {
  adminKey: string;
  sessionId: string;
}): Promise<void> {
  await openwaRequest<unknown>({
    apiKey: args.adminKey,
    sessionId: args.sessionId,
    path: '/logout',
    method: 'POST',
  });
}

export async function deleteSession(args: {
  adminKey: string;
  sessionId: string;
  timeoutMs?: number;
}): Promise<void> {
  await openwaRequest<unknown>({
    apiKey: args.adminKey,
    sessionId: args.sessionId,
    path: '',
    method: 'DELETE',
    timeoutMs: args.timeoutMs,
  });
}

/** An operator key that can act on this one session and nothing else. */
export async function createScopedKey(args: {
  adminKey: string;
  sessionId: string;
  timeoutMs?: number;
}): Promise<{ id: string; apiKey: string }> {
  const data = await openwaRequest<{ id?: string; apiKey?: string }>({
    apiKey: args.adminKey,
    sessionId: '',
    path: '',
    apiPath: '/api/auth/api-keys',
    method: 'POST',
    body: {
      name: scopedKeyName(args.sessionId),
      role: 'operator',
      allowedSessions: [args.sessionId],
    },
    timeoutMs: args.timeoutMs,
  });
  if (!data?.id || !data.apiKey) {
    throw new OpenWAError('OpenWA created the key but sent no key.', 502);
  }
  return { id: data.id, apiKey: data.apiKey };
}

export async function revokeKey(args: {
  adminKey: string;
  keyId: string;
  timeoutMs?: number;
}): Promise<void> {
  await openwaRequest<unknown>({
    apiKey: args.adminKey,
    sessionId: '',
    path: '',
    apiPath: `/api/auth/api-keys/${encodeURIComponent(args.keyId)}/revoke`,
    method: 'POST',
    timeoutMs: args.timeoutMs,
  });
}

/**
 * Ids of the active keys minted for a session. The row has no column for
 * the key id (144 leaves `app_secret` unused and this change adds no
 * migration), so a disconnect finds the key again by its name.
 */
export async function findScopedKeyIds(args: {
  adminKey: string;
  sessionId: string;
  timeoutMs?: number;
}): Promise<string[]> {
  const data = await openwaRequest<
    { id?: string; name?: string; isActive?: boolean }[]
  >({
    apiKey: args.adminKey,
    sessionId: '',
    path: '',
    apiPath: '/api/auth/api-keys',
    timeoutMs: args.timeoutMs,
  });
  const name = scopedKeyName(args.sessionId);
  return (Array.isArray(data) ? data : [])
    .filter((k) => k.name === name && k.isActive !== false && !!k.id)
    .map((k) => k.id as string);
}

/** The events the CRM's OpenWA webhook route consumes. */
export const OPENWA_WEBHOOK_EVENTS = [
  'message.received',
  // Own sends; filed only on a personal number (own-send.ts).
  'message.sent',
  'message.ack',
  'message.failed',
  'session.status',
  // WhatsApp groups (migration 114), company numbers only.
  'group.join',
  'group.leave',
  'group.join_request',
  'group.update',
] as const;

/**
 * How often the gateway offers one event, the most it takes: at once, then
 * after 5, 10, 20 and 40 seconds. After its own default of three it drops the
 * event for good within 15 seconds, and a restart of the CRM can take 30.
 */
const WEBHOOK_ATTEMPTS = 5;

export async function createWebhook(args: {
  adminKey: string;
  sessionId: string;
  url: string;
  secret: string;
  timeoutMs?: number;
}): Promise<{ id: string }> {
  const data = await openwaRequest<{ id?: string }>({
    apiKey: args.adminKey,
    sessionId: args.sessionId,
    path: '/webhooks',
    method: 'POST',
    body: {
      url: args.url,
      events: [...OPENWA_WEBHOOK_EVENTS],
      retryCount: WEBHOOK_ATTEMPTS,
      secret: args.secret,
    },
    timeoutMs: args.timeoutMs,
  });
  return { id: data?.id ?? '' };
}

/**
 * Bring a session's CRM webhook up to `OPENWA_WEBHOOK_EVENTS` and
 * `WEBHOOK_ATTEMPTS`, for a number connected before either grew. The row
 * stores no webhook id, so ours is found by path; events it already has are
 * kept. One GET and, only when something is missing, one PUT (operator role,
 * so the session's scoped key suffices). Idempotent.
 */
export async function updateWebhook(args: {
  apiKey: string;
  sessionId: string;
  timeoutMs?: number;
}): Promise<'updated' | 'unchanged' | 'missing'> {
  const hooks = await openwaRequest<
    { id?: string; url?: string; events?: string[]; retryCount?: number }[]
  >({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: '/webhooks',
    timeoutMs: args.timeoutMs,
  });
  const ours = (Array.isArray(hooks) ? hooks : []).find(
    (h) => !!h.id && (h.url ?? '').endsWith('/api/whatsapp/openwa/webhook')
  );
  if (!ours?.id) return 'missing';
  const have = Array.isArray(ours.events) ? ours.events : [];
  const missing = have.includes('*')
    ? []
    : OPENWA_WEBHOOK_EVENTS.filter((e) => !have.includes(e));
  const patch = {
    ...(missing.length > 0 ? { events: [...have, ...missing] } : {}),
    ...((ours.retryCount ?? 0) < WEBHOOK_ATTEMPTS
      ? { retryCount: WEBHOOK_ATTEMPTS }
      : {}),
  };
  if (Object.keys(patch).length === 0) return 'unchanged';
  await openwaRequest<unknown>({
    apiKey: args.apiKey,
    sessionId: args.sessionId,
    path: `/webhooks/${encodeURIComponent(ours.id)}`,
    method: 'PUT',
    body: patch,
    timeoutMs: args.timeoutMs,
  });
  return 'updated';
}
