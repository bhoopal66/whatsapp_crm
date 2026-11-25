/**
 * Meta Cloud API webhook payload → the neutral CRM inbound shape.
 *
 * The counterpart to `whapi-webhook.ts`. Meta nests everything under
 * `entry[].changes[].value.{messages,statuses,contacts,metadata}`;
 * Whapi posts a flat `{ messages[], statuses[] }`. Both land on the
 * types in `inbound.ts`, so the ~1200-line inbound pipeline — contact
 * dedup, conversation resolution, Flows, automations, AI auto-reply,
 * public webhook fan-out — runs unchanged for either provider.
 *
 * Everything here is pure and synchronous — no network, no database —
 * so the mapping is cheap to unit-test against captured payloads.
 *
 * ─── Differences that actually matter ─────────────────────────────
 *
 *  * **Tenancy.** Whapi's callback is authenticated by a secret in the
 *    URL and the channel id is only cross-checked. Meta signs the raw
 *    body (`X-Hub-Signature-256`), so here the payload IS the
 *    authenticated fact: `metadata.phone_number_id` selects the config
 *    row and the HMAC proves it. See `webhook-signature.ts`.
 *
 *  * **No echo of our own sends.** Whapi reports everything the number
 *    sends from anywhere, so its normaliser has to drop `from_me`.
 *    The Cloud API never delivers outbound as inbound, so `fromMe` is
 *    always false here.
 *
 *  * **Groups are not the inbox's.** The Groups API (deal rooms) posts
 *    to the same URL: the four `group_*` fields, messages carrying
 *    `group_id` and receipts with `recipient_type: 'group'`. All of it
 *    belongs to `lib/deal-rooms/webhook.ts`, so the normaliser skips it
 *    and `isGroup` is always false on what it returns.
 *
 *  * **Media has no link.** Whapi auto-downloads and hands over a
 *    `link`. Meta hands over an id that must be exchanged for a URL via
 *    `GET /{media-id}`, so `media.link` is null and the route resolves
 *    it. That is why `resolveInboundMediaUrl` is provider-aware.
 *
 *  * **TWO button-reply envelopes.** A tap on an *interactive* message
 *    arrives as `interactive.button_reply`; a tap on a *template's*
 *    quick-reply button arrives as a completely different `button`
 *    object carrying `payload`/`text`. Handling only the first is
 *    issue #478, and it is invisible in testing unless a template
 *    button is actually pressed. Both collapse to one reply id here.
 */

import {
  MAX_CARDS,
  metaContactToShared,
  contactCardsText,
  type MetaContactPayload,
  type SharedContact,
} from './contact-card';
import { isTemplateWebhookField } from './template-webhook';
import {
  isGroupChange,
  isGroupMessage,
  isGroupStatus,
} from '@/lib/deal-rooms/webhook';
import type {
  InboundReferral,
  NormalizedInboundMessage,
  NormalizedMedia,
  NormalizedMessageType,
  NormalizedStatus,
  NormalizedStatusValue,
  NormalizedWebhook,
} from './inbound';

// ============================================================
// Raw Meta shapes (only the fields we read)
// ============================================================

interface RawMetaMedia {
  id?: string;
  mime_type?: string;
  sha256?: string;
  caption?: string;
  filename?: string;
  file_size?: number | string;
}

interface RawMetaMessage {
  id?: string;
  from?: string;
  /** Business-scoped user id (BSUID) of the sender. */
  from_user_id?: string;
  /** Written inside a group (deal rooms): never a 1:1 message. */
  group_id?: string;
  timestamp?: number | string;
  type?: string;

  text?: { body?: string };

  image?: RawMetaMedia;
  video?: RawMetaMedia;
  audio?: RawMetaMedia & { voice?: boolean };
  document?: RawMetaMedia;
  sticker?: RawMetaMedia;

  location?: {
    latitude?: number;
    longitude?: number;
    name?: string;
    address?: string;
  };

  contacts?: MetaContactPayload[];

  reaction?: { message_id?: string; emoji?: string };

  /** Tap on an interactive (button/list) message we sent. */
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
  };

  /**
   * Tap on a TEMPLATE's quick-reply button. A different envelope
   * entirely from `interactive.button_reply` — `payload` carries what
   * we set as the button id, `text` the visible label.
   */
  button?: { payload?: string; text?: string };

  /**
   * Quoted (swipe-reply) parent, or the message a button belongs to.
   * A forwarded message carries only the two flags and no `id`.
   */
  context?: {
    id?: string;
    from?: string;
    forwarded?: boolean;
    frequently_forwarded?: boolean;
  };

  /** Present on a type Meta could not deliver to us. */
  errors?: Array<{ code?: number; title?: string; message?: string }>;

  /** The ad, post or link that opened the chat (Click-to-WhatsApp etc.). */
  referral?: {
    source_type?: string;
    source_id?: string;
    source_url?: string;
    headline?: string;
    body?: string;
    ctwa_clid?: string;
  };
}

/**
 * A delivery receipt. Exported (unlike the other raw shapes) because
 * the cost ledger takes the object verbatim: `pricing` is what Meta
 * bills on, and it is deliberately NOT lifted into `NormalizedStatus`
 * — Whapi callbacks carry nothing like it, and the neutral shape is
 * meant to stay provider-blind.
 */
export interface RawMetaStatus {
  id?: string;
  status?: string;
  timestamp?: number | string;
  recipient_id?: string;
  /** `'group'` on a receipt for a group send; `recipient_id` is the group. */
  recipient_type?: string;
  errors?: Array<{
    code?: number;
    title?: string;
    message?: string;
    error_data?: { details?: string };
  }>;
  /** Per-message pricing (PMP), present on `sent`/`delivered`. */
  pricing?: {
    billable?: boolean;
    pricing_model?: string;
    category?: string;
    type?: string;
  };
  /** The pre-PMP conversation envelope; still sent by older API versions. */
  conversation?: {
    id?: string;
    origin?: { type?: string };
    expiration_timestamp?: string;
  };
}

interface RawMetaContact {
  wa_id?: string;
  /** Business-scoped user id (BSUID). */
  user_id?: string;
  profile?: { name?: string };
}

interface RawMetaValue {
  messaging_product?: string;
  metadata?: { display_phone_number?: string; phone_number_id?: string };
  contacts?: RawMetaContact[];
  messages?: RawMetaMessage[];
  statuses?: RawMetaStatus[];
}

interface RawMetaChange {
  field?: string;
  value?: RawMetaValue;
}

export interface RawMetaWebhookPayload {
  object?: string;
  entry?: Array<{ id?: string; changes?: RawMetaChange[] }>;
}

// ============================================================
// Helpers
// ============================================================

/** Digits only, matching what the CRM stores and compares on. */
function digitsOnly(value: string | undefined | null): string {
  return (value || '').replace(/\D/g, '');
}

/**
 * Meta sends timestamps as unix *seconds*, as a string. Downstream
 * persistence does `new Date(parseInt(ts) * 1000)`, so normalise to a
 * seconds string exactly as the Whapi normaliser does.
 */
function normalizeTimestamp(value: number | string | undefined): string {
  if (typeof value === 'number') return String(Math.floor(value));
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  return String(Math.floor(Date.now() / 1000));
}

function toMedia(raw: RawMetaMedia | undefined): NormalizedMedia | null {
  if (!raw) return null;
  const size =
    typeof raw.file_size === 'string'
      ? parseInt(raw.file_size, 10)
      : raw.file_size;
  return {
    id: raw.id ?? null,
    mimeType: raw.mime_type ?? null,
    // Meta never includes a direct link — the id must be exchanged for
    // a short-lived URL via GET /{media-id}. The route does that.
    link: null,
    filename: raw.filename ?? null,
    fileSize: typeof size === 'number' && !Number.isNaN(size) ? size : null,
  };
}

/**
 * Map Meta's message type onto the CRM's content types.
 *
 * `sticker` and `contacts` have no column value of their own and are
 * narrowed by the route; they are surfaced here so it can.
 */
function toMessageType(raw: RawMetaMessage): NormalizedMessageType {
  switch (raw.type) {
    case 'text':
      return 'text';
    case 'image':
      return 'image';
    case 'video':
      return 'video';
    case 'audio':
      return 'audio';
    case 'document':
      return 'document';
    case 'sticker':
      return 'sticker';
    case 'location':
      return 'location';
    case 'contacts':
      return 'contacts';
    case 'reaction':
      return 'reaction';
    case 'interactive':
    case 'button':
      return 'interactive';
    default:
      // 'unsupported', 'system', 'order', 'ephemeral', anything new.
      return 'unsupported';
  }
}

/** Meta's status vocabulary maps 1:1 onto the `messages.status` CHECK values. */
function toStatusValue(raw: string | undefined): NormalizedStatusValue | null {
  switch (raw) {
    case 'sent':
      return 'sent';
    case 'delivered':
      return 'delivered';
    case 'read':
      return 'read';
    case 'failed':
      return 'failed';
    // 'deleted' and 'warning' carry no state the ladder models.
    default:
      return null;
  }
}

// ============================================================
// Message normalisation
// ============================================================

export function normalizeMetaMessage(
  raw: RawMetaMessage,
  /** `contacts[]` from the same change, for the sender's display name. */
  contacts: RawMetaContact[]
): NormalizedInboundMessage | null {
  const id = raw.id;
  const from = digitsOnly(raw.from);
  if (!id || !from) return null;

  const type = toMessageType(raw);

  // Media lives under a key named for the type.
  const media =
    toMedia(raw.image) ??
    toMedia(raw.video) ??
    toMedia(raw.audio) ??
    toMedia(raw.document) ??
    toMedia(raw.sticker);

  // Both button envelopes collapse here. `interactive.button_reply` is
  // a tap on an interactive message; `button.payload` is a tap on a
  // template's quick-reply button (issue #478).
  const buttonReply = raw.interactive?.button_reply;
  const listReply = raw.interactive?.list_reply;
  const templateButton = raw.button;

  const interactiveReplyId =
    buttonReply?.id ?? listReply?.id ?? templateButton?.payload ?? null;
  const interactiveReplyTitle =
    buttonReply?.title ?? listReply?.title ?? templateButton?.text ?? null;

  const sharedContacts =
    raw.type === 'contacts' && raw.contacts?.length
      ? raw.contacts
          .slice(0, MAX_CARDS)
          .map(metaContactToShared)
          .filter((c): c is SharedContact => c !== null)
      : null;

  // Body text, or a media caption, or the label of whatever was tapped
  // — the same precedence the Whapi normaliser uses, so a flow reading
  // `text` behaves identically on both providers.
  const captionSource =
    raw.image ?? raw.video ?? raw.document ?? raw.audio ?? raw.sticker;
  const text =
    raw.text?.body ??
    captionSource?.caption ??
    interactiveReplyTitle ??
    (sharedContacts ? contactCardsText(sharedContacts) : null) ??
    null;

  // The `contacts[]` entry that names this sender — never another
  // sender's in the same batch.
  const sender = contacts.find((c) => digitsOnly(c.wa_id) === from);
  const profileName = sender?.profile?.name;
  const bsuid = nonEmpty(raw.from_user_id) ?? nonEmpty(sender?.user_id);
  const referral = toReferral(raw.referral);

  return {
    id,
    from,
    // Synthesised so downstream code that parses a chat id (and the
    // `chatIdToPhone` helper) behaves the same on both providers. The
    // Cloud API has no chat-id concept of its own.
    chatId: `${from}@s.whatsapp.net`,
    fromName: profileName || null,
    timestamp: normalizeTimestamp(raw.timestamp),
    type,
    text,
    media,
    location: raw.location
      ? {
          latitude: raw.location.latitude ?? 0,
          longitude: raw.location.longitude ?? 0,
          name: raw.location.name,
          address: raw.location.address,
        }
      : null,
    contacts: sharedContacts && sharedContacts.length ? sharedContacts : null,
    reaction:
      type === 'reaction' && raw.reaction?.message_id
        ? {
            targetMessageId: raw.reaction.message_id,
            // An empty emoji is Meta's "reaction removed".
            emoji: raw.reaction.emoji ?? '',
          }
        : null,
    interactiveReplyId,
    interactiveReplyTitle,
    // A template-button tap carries `context.id` pointing at the
    // template message; that is a quote for our purposes too.
    contextMessageId: raw.context?.id ?? null,
    forwarded:
      raw.context?.forwarded === true ||
      raw.context?.frequently_forwarded === true,
    // The Cloud API never echoes our own sends back as inbound, and a
    // group message never gets here (`normalizeMetaWebhook` leaves it to
    // the deal-room handler) — so neither Whapi filter is needed.
    fromMe: false,
    isGroup: false,
    ...(referral ? { referral } : {}),
    // Only a Click-to-WhatsApp ad opens the 72 h free-entry window.
    freeEntry: referral?.sourceType === 'ad',
    ...(bsuid ? { bsuid } : {}),
  };
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function toReferral(
  raw: RawMetaMessage['referral']
): InboundReferral | undefined {
  const sourceType = nonEmpty(raw?.source_type);
  if (!raw || !sourceType) return undefined;
  const referral: InboundReferral = { sourceType };
  const sourceId = nonEmpty(raw.source_id);
  const sourceUrl = nonEmpty(raw.source_url);
  const headline = nonEmpty(raw.headline);
  const body = nonEmpty(raw.body);
  const ctwaClid = nonEmpty(raw.ctwa_clid);
  if (sourceId) referral.sourceId = sourceId;
  if (sourceUrl) referral.sourceUrl = sourceUrl;
  if (headline) referral.headline = headline;
  if (body) referral.body = body;
  if (ctwaClid) referral.ctwaClid = ctwaClid;
  return referral;
}

/** Unknown types already reported, so a stream of them logs one line each. */
const reportedUnknownTypes = new Set<string>();

export function normalizeMetaStatus(
  raw: RawMetaStatus
): NormalizedStatus | null {
  const messageId = raw.id;
  const status = toStatusValue(raw.status);
  if (!messageId || !status) return null;

  const normalized: NormalizedStatus = {
    messageId,
    status,
    recipientPhone: digitsOnly(raw.recipient_id),
    timestamp: normalizeTimestamp(raw.timestamp),
  };

  // Only the first error: Meta sends one in practice, and the reason a
  // recipient failed is one line in the UI, not a list.
  const first = raw.errors?.[0];
  if (first) {
    const error: NonNullable<NormalizedStatus['error']> = {};
    if (typeof first.code === 'number') error.code = first.code;
    if (first.title) error.title = first.title;
    if (first.error_data?.details) error.details = first.error_data.details;
    if (Object.keys(error).length > 0) normalized.error = error;
  }

  return normalized;
}

// ============================================================
// Envelope
// ============================================================

/**
 * Flatten a Cloud API callback into the neutral shape.
 *
 * One POST can carry several entries and several changes, each with its
 * own `value`. Only `field: 'messages'` changes are handled here —
 * `message_template_status_update` (template review results) is a
 * different concern and belongs to `template-webhook.ts`. Within them,
 * group messages and group receipts are skipped: they belong to the
 * deal-room handler and must never reach the 1:1 inbox.
 *
 * `channelId` comes from `metadata.phone_number_id`, which is what the
 * route matches against `whatsapp_config.phone_number_id` to find the
 * account. Unlike Whapi's channel id this is load-bearing rather than a
 * cross-check — but the request's HMAC signature is what makes trusting
 * it safe.
 */
export function normalizeMetaWebhook(
  payload: RawMetaWebhookPayload,
  // Keep only the changes for this number. Meta may batch several
  // numbers into one POST, and each belongs to its own account and must
  // be filed under its own channel — see `metaPhoneNumberIds`.
  onlyPhoneNumberId?: string
): NormalizedWebhook {
  const messages: NormalizedInboundMessage[] = [];
  const statuses: NormalizedStatus[] = [];
  let channelId: string | null = null;

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field && change.field !== 'messages') continue;
      const value = change.value;
      if (!value) continue;
      if (
        onlyPhoneNumberId &&
        value.metadata?.phone_number_id !== onlyPhoneNumberId
      ) {
        continue;
      }

      if (!channelId && value.metadata?.phone_number_id) {
        channelId = value.metadata.phone_number_id;
      }

      const contacts = value.contacts ?? [];

      for (const raw of value.messages ?? []) {
        if (isGroupMessage(raw)) continue;
        const normalized = normalizeMetaMessage(raw, contacts);
        if (!normalized) continue;
        // Unsupported types carry nothing renderable and would insert a
        // blank bubble. Dropped, matching the Whapi normaliser — but said
        // once per type, so a new Meta type is not lost without a trace.
        if (normalized.type === 'unsupported') {
          const type = String(raw.type ?? '(none)');
          if (!reportedUnknownTypes.has(type)) {
            reportedUnknownTypes.add(type);
            console.warn(
              `[meta-webhook] skipping messages of unsupported type "${type}"`
            );
          }
          continue;
        }
        messages.push(normalized);
      }

      for (const raw of value.statuses ?? []) {
        if (isGroupStatus(raw)) continue;
        const normalized = normalizeMetaStatus(raw);
        if (normalized) statuses.push(normalized);
      }
    }
  }

  return {
    channelId,
    eventType: 'messages',
    eventMethod: 'post',
    messages,
    statuses,
  };
}

/**
 * Every raw `statuses[]` object in the callback, paired with the number
 * it belongs to — the input the Meta cost ledger wants (migration 051).
 *
 * Separate from `normalizeMetaWebhook` on purpose: that flattens onto
 * the provider-neutral shape and drops `pricing` with it, while the
 * ledger function is written against Meta's own object. Statuses the
 * normaliser discards (`deleted`, `warning`) are kept here — the
 * ledger records them uncosted, which is what makes a receipt visible
 * next to the send it belongs to.
 *
 * Receipts for group sends (`recipient_type: 'group'`) are left out:
 * the Meta route costs them per member through
 * `recordGroupMessageCosts` (migration 100), which also lifts them onto
 * the deal room's message.
 */
export function collectMetaStatuses(
  payload: RawMetaWebhookPayload
): Array<{ phoneNumberId: string; status: RawMetaStatus }> {
  const out: Array<{ phoneNumberId: string; status: RawMetaStatus }> = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field && change.field !== 'messages') continue;
      const value = change.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      if (!value || !phoneNumberId) continue;
      for (const status of value.statuses ?? []) {
        if (!status?.id || !status.status) continue;
        if (isGroupStatus(status)) continue;
        out.push({ phoneNumberId, status });
      }
    }
  }
  return out;
}

/**
 * Does this payload carry template lifecycle events? Those go to
 * `template-webhook.ts`, which updates `message_templates`. The same
 * POST can carry `messages` changes too, and the route processes both.
 *
 * Any field that handler accepts, not only status updates: a
 * quality-only or components-only callback used to fall through to the
 * phone-number path, find no `phone_number_id`, and be dropped — so no
 * template ever got a quality score.
 */
export function isTemplateWebhookPayload(
  payload: RawMetaWebhookPayload
): boolean {
  return (payload.entry ?? []).some((entry) =>
    (entry.changes ?? []).some(
      (change) => !!change.field && isTemplateWebhookField(change.field)
    )
  );
}

/**
 * WABA-level fields that feed the watch-only number health record
 * (migration 188, `lib/whatsapp/meta-health`). The template fields feed
 * it too, but they are already template fields.
 */
const META_HEALTH_WEBHOOK_FIELDS: ReadonlySet<string> = new Set([
  'phone_number_quality_update',
  'account_update',
  'account_review_update',
]);

export function isMetaHealthWebhookField(field: string): boolean {
  return META_HEALTH_WEBHOOK_FIELDS.has(field);
}

/** A field addressed to a WABA (`entry.id`), not to a phone number. */
export function isWabaLevelWebhookField(field: string): boolean {
  return isTemplateWebhookField(field) || isMetaHealthWebhookField(field);
}

/**
 * Does this payload carry a WABA-level change: a template event, or a
 * number/account health event? Those entries are looked up and verified
 * by WABA id. `isTemplateWebhookPayload` stays the narrower question.
 */
export function isWabaLevelWebhookPayload(
  payload: RawMetaWebhookPayload
): boolean {
  return (payload.entry ?? []).some((entry) =>
    (entry.changes ?? []).some(
      (change) => !!change.field && isWabaLevelWebhookField(change.field)
    )
  );
}

/**
 * Every distinct `metadata.phone_number_id` in a messages callback, in
 * order of appearance. One POST can batch several numbers; the webhook
 * route resolves, authenticates and processes each on its own, so one
 * number's messages are never filed under another's account or channel.
 * The Groups API fields (`group_*`, deal rooms) are per number too, so
 * their ids are listed: their signature is checked with that number's
 * app secret, and that number's account handles them.
 *
 * Strings only. Meta always sends one, but this runs on a body whose
 * signature has not been checked yet, and a forged number or object here
 * used to reach the drop tally's string handling and throw — a 500 and
 * a stack trace per unauthenticated POST.
 */
export function metaPhoneNumberIds(payload: RawMetaWebhookPayload): string[] {
  // A Set: `ids.includes` made this quadratic on an unsigned body.
  const ids = new Set<string>();
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field && change.field !== 'messages' && !isGroupChange(change))
        continue;
      const id: unknown = change.value?.metadata?.phone_number_id;
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return [...ids];
}

/**
 * How many events a callback carries: its messages and receipts, a change
 * with neither (a template or group event) counting as one.
 */
export function countMetaEvents(payload: RawMetaWebhookPayload): number {
  const length = (list: unknown) => (Array.isArray(list) ? list.length : 0);
  let events = 0;
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      events += Math.max(1, length(value?.messages) + length(value?.statuses));
    }
  }
  return events;
}

/**
 * Whether a parsed body has the shape every walk over it assumes: an
 * object whose `entry`, if present, is an array of objects, each with
 * an `id` that is not an object and a `changes` array of objects.
 * Meta's own callbacks always have it. The route checks it before
 * anything reads the body, because that happens before the signature
 * is checked: `null`, `{"entry":5}`, `{"entry":[null]}` or an `id` of
 * `{"toString":null}` otherwise threw on the first read — an
 * unauthenticated 500 and a stack trace in the log per POST.
 */
export function isMetaWebhookShape(
  payload: unknown
): payload is RawMetaWebhookPayload {
  if (!isPlainObject(payload)) return false;
  const { entry } = payload;
  if (entry === undefined) return true;
  if (!Array.isArray(entry)) return false;
  return entry.every((item: unknown) => {
    if (!isPlainObject(item)) return false;
    const { id, changes } = item;
    if (typeof id === 'object' && id !== null) return false;
    if (changes === undefined) return true;
    return Array.isArray(changes) && changes.every(isPlainObject);
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
