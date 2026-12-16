// ============================================================
// Taamul Compass — status notifications (migration 056).
//
// Compass tells a customer that something happened to their bank
// account application ("documents received", "approved", ...). Three
// rules shape this, each a requirement rather than a preference:
//
//   1. ALWAYS the Meta Cloud API number. These used to go on a
//      linked-device number (Whapi / OpenWA), and the volume of
//      unsolicited updates got those numbers restricted. Meta allows
//      free text only within 24 hours of the customer's last message
//      to the number; outside that window the update goes as the
//      Meta-approved template worded like it (submitted / approved,
//      `meta-template.ts`), with the company and bank read out of
//      Compass's text. A message no template matches, or an image or
//      document, cannot go outside the window
//      (`no_template_for_message`, `outside_service_window`). If the
//      Meta number is not connected the send FAILS
//      (`meta_not_connected`) instead of falling back to a
//      linked-device number.
//   2. Land in the EXISTING chat and leave it where it is. The message
//      goes into the contact's one conversation (resolved exactly as the
//      public messages API does), and nothing here writes
//      `conversations.user_id` / `assigned_agent_id` or the contact's
//      owner. The agent handling that customer sees the update appear in
//      their own thread. The message carries no `sender_id`, so the
//      Inbox does not name a human as its sender either, and an existing
//      contact's name is not overwritten with the ERP's spelling.
//      The one exception is opt-in (migration 236, off by default):
//      with `compass_assign_enabled` on, a 1:1 chat that NOBODY holds
//      goes to the case's agent and is shared with its coordinator
//      (`lib/assignment/compass-case.ts`). A held chat is never moved.
//
//   3. At most once per `idempotency_key`. Compass will retry on a
//      timeout; the customer must not hear "approved" twice. The key is
//      claimed (row inserted as `sending`) before the gateway call.
//      Only a `failed` claim, or a `sending` claim abandoned for longer
//      than STALE_CLAIM_MS (the process died mid-send), may be retried,
//      and neither once DELIVERY_UNCONFIRMED is on the row: that is
//      written right before the gateway call and removed only by a
//      definite refusal or the `sent` record, so a row carrying it may
//      already have reached the customer.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  ContactLookupError,
  findExistingContact,
  findMatchingContacts,
  isUniqueViolation,
  type ExistingContact,
} from '@/lib/contacts/dedupe';
import {
  DELIVERY_UNCONFIRMED,
  isClaimRetryable,
  isUnconfirmed,
  type NotificationStatus,
} from '@/lib/compass/notification-status';
import { parseCompassId, normalizeCompassPhone } from '@/lib/compass/contacts';
import {
  ChannelError,
  resolveSendChannel,
  type ConversationNumbers,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import { setLeadSourceIfEmpty } from '@/lib/leads/lead-source';
import { sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils';
import { consentRefusal } from '@/lib/whatsapp/send-origin';
import { resolveTemplateRow } from '@/lib/whatsapp/template-body';
import {
  compassTemplateFor,
  compassTemplateProblem,
  serviceWindowOpen,
  type CompassTemplateProblem,
} from '@/lib/compass/meta-template';
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation';
import { assignFromCompassCase } from '@/lib/assignment/compass-case';
import { isNumberDown } from '@/lib/whatsapp/stand-in';
import {
  sendMessageToConversation,
  validateSendMessageParams,
  SendMessageError,
} from '@/lib/whatsapp/send-message';
import {
  SubmissionGroupSendUnconfirmedError,
  SubmissionGroupSentNotRecordedError,
  SubmissionGroupSystemNotSentError,
  type SystemSendResult,
} from '@/lib/submission-groups/service';

const DELIVERY_UNCONFIRMED_MESSAGE =
  'The message was handed to WhatsApp and its outcome is not confirmed. The customer may have received it, so it is not sent again.';

export const NOTIFICATION_TYPES = ['text', 'image', 'document'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

const MAX_KEY_LENGTH = 200;
const MAX_LABEL_LENGTH = 200;
/** WhatsApp's text body limit. */
const MAX_TEXT_LENGTH = 4096;

export class NotifyError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'NotifyError';
    this.code = code;
    this.status = status;
  }
}

export interface NotificationRequest {
  idempotencyKey: string;
  compassId: string | null;
  /** Digits-only phone, when given explicitly. */
  to: string | null;
  type: NotificationType;
  text: string | null;
  mediaUrl: string | null;
  filename: string | null;
  event: string | null;
  reference: string | null;
  /** Names a contact created by this send (ignored for existing ones). */
  name: string | null;
}

function label(
  body: Record<string, unknown>,
  field: string,
  max = MAX_LABEL_LENGTH
): string | null {
  const value = body[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new NotifyError('bad_request', `'${field}' must be a string`, 400);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new NotifyError(
      'bad_request',
      `'${field}' exceeds ${max} characters`,
      400
    );
  }
  return trimmed || null;
}

/** Validate a POST body. Pure; throws `NotifyError` (400) on bad input. */
export function parseNotificationRequest(input: unknown): NotificationRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new NotifyError(
      'bad_request',
      'Request body must be a JSON object',
      400
    );
  }
  const body = input as Record<string, unknown>;

  const idempotencyKey = label(body, 'idempotency_key', MAX_KEY_LENGTH);
  if (!idempotencyKey) {
    throw new NotifyError(
      'bad_request',
      '\'idempotency_key\' is required — use something unique to this status change, e.g. "APP-2291:approved"',
      400
    );
  }

  const compassId =
    body.compass_id === undefined || body.compass_id === null
      ? null
      : parseCompassId(body.compass_id);
  if (body.compass_id !== undefined && body.compass_id !== null && !compassId) {
    throw new NotifyError('bad_request', "'compass_id' is invalid", 400);
  }

  let to: string | null = null;
  if (body.to !== undefined && body.to !== null && body.to !== '') {
    const phone = normalizeCompassPhone(body.to);
    if (!phone.ok) {
      throw new NotifyError(
        'bad_request',
        phone.error.replace("'phone'", "'to'"),
        400
      );
    }
    to = phone.phone;
  }

  if (!to && !compassId) {
    throw new NotifyError(
      'bad_request',
      "Either 'to' (a phone number) or 'compass_id' is required",
      400
    );
  }

  const type = (body.type ?? 'text') as NotificationType;
  if (!(NOTIFICATION_TYPES as readonly string[]).includes(type)) {
    throw new NotifyError(
      'bad_request',
      `'type' must be one of: ${NOTIFICATION_TYPES.join(', ')}`,
      400
    );
  }

  const text = label(body, 'text', MAX_TEXT_LENGTH);
  const mediaUrl = label(body, 'media_url', 2048);
  if (mediaUrl && !/^https:\/\//i.test(mediaUrl)) {
    throw new NotifyError(
      'bad_request',
      "'media_url' must be an https:// URL",
      400
    );
  }

  // Same shape rules the send core enforces (text needs text, media
  // needs a URL, captions ≤ 1024), checked before anything is claimed.
  try {
    validateSendMessageParams({
      messageType: type,
      contentText: text,
      mediaUrl,
    });
  } catch (err) {
    if (err instanceof SendMessageError) {
      throw new NotifyError(
        'bad_request',
        err.message
          .replace('content_text', "'text'")
          .replace('media_url', "'media_url'"),
        400
      );
    }
    throw err;
  }

  return {
    idempotencyKey,
    compassId,
    to,
    type,
    text,
    mediaUrl,
    filename: label(body, 'filename'),
    event: label(body, 'event'),
    reference: label(body, 'reference'),
    name: label(body, 'name'),
  };
}

const deliveryUnconfirmed = () =>
  new NotifyError(DELIVERY_UNCONFIRMED, DELIVERY_UNCONFIRMED_MESSAGE, 409);

const notificationLookupFailed = () =>
  new NotifyError(
    'notification_lookup_failed',
    'The notification could not be looked up. Retry later with the same idempotency_key.',
    503
  );

const sendInProgress = () =>
  new NotifyError(
    'in_progress',
    'A notification with this idempotency_key is being sent right now — check its status with GET before retrying',
    409
  );

// ---------- the stored log row ----------

export const NOTIFICATION_SELECT = '*, message:messages(status, message_id)';

export interface ApiCompassNotification {
  id: string;
  idempotency_key: string;
  /** A row that stuck after the hand-over is `failed`, whatever is stored. */
  status: NotificationStatus;
  /** WhatsApp delivery progress once sent: sent → delivered → read, or failed. */
  delivery_status: string | null;
  compass_id: string | null;
  event: string | null;
  reference: string | null;
  phone: string | null;
  text: string | null;
  message_id: string | null;
  whatsapp_message_id: string | null;
  conversation_id: string | null;
  contact_id: string | null;
  /** Where it went: the customer's 1:1 chat, or their submission group (170). */
  delivered_to: 'customer' | 'group' | null;
  submission_group_id: string | null;
  error: { code: string; message: string } | null;
  created_at: string;
  updated_at: string;
}

export function serializeNotification(
  row: Record<string, unknown>
): ApiCompassNotification {
  const message = row.message as {
    status?: string;
    message_id?: string;
  } | null;
  // The mark of a live send is not an error yet.
  const unconfirmed = isUnconfirmed({
    status: row.status as string,
    updated_at: row.updated_at as string,
    error_code: row.error_code as string | null,
  });
  const status = unconfirmed ? 'failed' : (row.status as NotificationStatus);
  return {
    id: row.id as string,
    idempotency_key: row.idempotency_key as string,
    status,
    delivery_status: message?.status ?? null,
    compass_id: (row.compass_id as string | null) ?? null,
    event: (row.event as string | null) ?? null,
    reference: (row.reference as string | null) ?? null,
    phone: (row.phone as string | null) ?? null,
    text: (row.content_text as string | null) ?? null,
    message_id: (row.message_id as string | null) ?? null,
    whatsapp_message_id: message?.message_id ?? null,
    conversation_id: (row.conversation_id as string | null) ?? null,
    contact_id: (row.contact_id as string | null) ?? null,
    // An unconfirmed group post names its group too.
    delivered_to:
      row.submission_group_id && status === 'sent'
        ? 'group'
        : row.message_id
          ? 'customer'
          : null,
    submission_group_id: (row.submission_group_id as string | null) ?? null,
    error:
      row.error_code && status !== 'sending'
        ? {
            code: row.error_code as string,
            message: (row.error_message as string | null) ?? '',
          }
        : null,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

// ---------- orchestration ----------

export interface NotificationOutcome {
  notification: ApiCompassNotification;
  /** True when this key had already been sent; nothing was sent now. */
  duplicate: boolean;
  contactCreated: boolean;
  conversationCreated: boolean;
}

/** Null: no such row. A failed read throws a retryable 503. */
async function loadNotification(
  db: SupabaseClient,
  accountId: string,
  where: { id: string } | { idempotency_key: string }
): Promise<Record<string, unknown> | null> {
  let query = db
    .from('compass_notifications')
    .select(NOTIFICATION_SELECT)
    .eq('account_id', accountId);
  query =
    'id' in where
      ? query.eq('id', where.id)
      : query.eq('idempotency_key', where.idempotency_key);
  const { data, error } = await query.maybeSingle();
  if (error) throw notificationLookupFailed();
  return (data as Record<string, unknown> | null) ?? null;
}

/**
 * An unconfirmed group post that WhatsApp's echo has since proved: the
 * group's own row was corrected to 'sent' (inbound.ts), so the notification
 * is settled sent and returned. Null: still unconfirmed.
 */
async function settledByEcho(
  db: SupabaseClient,
  row: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  // Both: only a post marked as handed over in a group carries the group.
  if (!row.submission_group_id || !row.group_message_id) return null;
  const { data, error } = await db
    .from('submission_group_messages')
    .select('send_status')
    .eq('id', row.group_message_id)
    .maybeSingle();
  if (error) throw notificationLookupFailed();
  if ((data as { send_status?: string } | null)?.send_status !== 'sent') {
    return null;
  }
  const fields = {
    status: 'sent',
    error_code: null,
    error_message: null,
    updated_at: stampAfter(row.updated_at as string),
  };
  const { error: writeError } = await db
    .from('compass_notifications')
    .update(fields)
    .eq('id', row.id as string)
    .eq('updated_at', row.updated_at as string);
  if (writeError) {
    console.error('[compass/notify] could not record the echo:', writeError);
  }
  return { ...row, ...fields };
}

export async function getNotificationByKey(
  db: SupabaseClient,
  accountId: string,
  idempotencyKey: string
): Promise<ApiCompassNotification | null> {
  const row = await loadNotification(db, accountId, {
    idempotency_key: idempotencyKey,
  });
  if (!row) return null;
  const echoed = isUnconfirmed(row as unknown as StoredRow)
    ? await settledByEcho(db, row)
    : null;
  return serializeNotification(echoed ?? row);
}

type StoredRow = Parameters<typeof isUnconfirmed>[0];

/** Now, but always later than `previous`: two writers never share a stamp. */
function stampAfter(previous?: string): string {
  const last = previous ? new Date(previous).getTime() : 0;
  return new Date(Math.max(Date.now(), last + 1)).toISOString();
}

/**
 * Claim the key. Returns the claimed row id, the claim's token (the
 * `updated_at` it wrote) and the group message of the last try, which sent
 * nothing (a try that may have is never claimed again), or the already-sent
 * row when this is a duplicate. Throws `in_progress` (409) while another
 * request holds a live claim.
 */
async function claim(
  db: SupabaseClient,
  accountId: string,
  req: NotificationRequest
): Promise<
  | { id: string; token: string; lastGroupMessage: string | null }
  | { duplicateOf: Record<string, unknown> }
> {
  const fields = {
    compass_id: req.compassId,
    event: req.event,
    reference: req.reference,
    phone: req.to,
    content_text: req.text,
    status: 'sending',
    error_code: null,
    error_message: null,
    updated_at: stampAfter(),
  };

  const { data: inserted, error } = await db
    .from('compass_notifications')
    .insert({
      ...fields,
      account_id: accountId,
      idempotency_key: req.idempotencyKey,
    })
    .select('id')
    .single();

  if (inserted) {
    return {
      id: inserted.id as string,
      token: fields.updated_at,
      lastGroupMessage: null,
    };
  }
  if (!isUniqueViolation(error)) {
    throw new NotifyError('internal', 'Failed to record the notification', 500);
  }

  const existing = await loadNotification(db, accountId, {
    idempotency_key: req.idempotencyKey,
  });
  if (!existing) {
    throw new NotifyError('internal', 'Failed to record the notification', 500);
  }
  if (existing.status === 'sent') return { duplicateOf: existing };

  const row = existing as {
    status: string;
    updated_at: string;
    error_code: string | null;
  };
  // A marked `sending` row that is still fresh is a live send (below).
  if (isUnconfirmed(row)) {
    const echoed = await settledByEcho(db, existing);
    if (echoed) return { duplicateOf: echoed };
    throw deliveryUnconfirmed();
  }
  if (isClaimRetryable(row)) {
    // Compare-and-set on updated_at: of two retries racing for the same
    // failed/stale claim, exactly one matches the old timestamp.
    const token = stampAfter(row.updated_at);
    const { data: reclaimed } = await db
      .from('compass_notifications')
      .update({ ...fields, updated_at: token })
      .eq('id', existing.id as string)
      .eq('updated_at', existing.updated_at as string)
      .select('id');
    if (reclaimed && reclaimed.length > 0) {
      return {
        id: reclaimed[0].id as string,
        token,
        lastGroupMessage: existing.group_message_id
          ? String(existing.group_message_id)
          : null,
      };
    }
  }

  throw sendInProgress();
}

const customerOptedOut = () =>
  new NotifyError(
    'customer_opted_out',
    'The customer has opted out of WhatsApp messages. Nothing was sent.',
    422
  );

/** A contact read whose failure answers a retryable 503. */
async function readContacts<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if (!(err instanceof ContactLookupError)) throw err;
    throw new NotifyError(
      'contact_lookup_failed',
      'The customer could not be looked up. Nothing was sent — retry later with the same idempotency_key.',
      503
    );
  }
}

/**
 * The CRM contact a 1:1 update would reach, found the way
 * `resolveConversationByPhone` finds it, or null when this phone has
 * none. Throws the group path's 422 when it, or any other contact this
 * phone matches, opted out or is do-not-contact (the opt-out may sit on
 * an older local-format twin), and a retryable 503 when that cannot be
 * read.
 */
async function consentingContact(
  db: SupabaseClient,
  accountId: string,
  phone: string
): Promise<ExistingContact | null> {
  const number = sanitizePhoneForMeta(`+${phone}`);
  const contact = await readContacts(
    findExistingContact(db, accountId, number)
  );
  const matches = await readContacts(
    findMatchingContacts(db, accountId, number)
  );
  const registers = [contact, ...matches] as ({
    opted_out_at?: string | null;
    do_not_contact_at?: string | null;
  } | null)[];
  if (registers.some((r) => consentRefusal(r))) throw customerOptedOut();
  return contact;
}

/**
 * The Meta number this notification would go out on, and the chat this
 * contact already has, or null when the account has no Meta number.
 * Read-only: nothing is created. `chatUnread`: whether they have a chat
 * could not be read (the Meta number is the same either way).
 *
 * It asks `resolveSendChannel` exactly what the send core will ask it
 * (surface 'api', provider 'meta', the chat's own numbers). A provider pin outranks a chat pinned to a linked-device
 * number, so the answer is the account's one Meta number.
 */
async function metaNumberFor(
  db: SupabaseClient,
  accountId: string,
  contact: ExistingContact | null
): Promise<{
  channel: WhatsAppChannel;
  conversationId: string | null;
  chatUnread: boolean;
} | null> {
  let conversationId: string | null = null;
  let chatUnread = false;
  let numbers: ConversationNumbers | undefined;
  if (contact) {
    const { data, error } = await db
      .from('conversations')
      .select('id, channel_id, send_channel_id')
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .is('personal_owner_id', null)
      .order('created_at', { ascending: true })
      .limit(1);
    chatUnread = !!error;
    const chat = (
      data as Array<{
        id: string;
        channel_id: string | null;
        send_channel_id: string | null;
      }> | null
    )?.[0];
    if (chat) {
      conversationId = chat.id;
      numbers = {
        channelId: chat.channel_id ?? null,
        sendChannelId: chat.send_channel_id ?? null,
      };
    }
  }

  let channel: WhatsAppChannel;
  try {
    channel = await resolveSendChannel(
      db,
      accountId,
      'api',
      conversationId,
      'meta',
      null,
      numbers
    );
  } catch (err) {
    if (err instanceof ChannelError && err.code === 'whatsapp_not_configured') {
      return null;
    }
    throw err;
  }
  // No Meta number at all: the resolver fell back to another kind,
  // which `requireProvider` would refuse at send time anyway.
  return channel.provider === 'meta'
    ? { channel, conversationId, chatUnread }
    : null;
}

/**
 * Is the customer's 24-hour window on this Meta number open? It is when
 * they wrote to that number less than `SERVICE_WINDOW_MS` ago. Null when
 * it cannot be read: the template is accepted inside the window too, so
 * that is the send that cannot be refused for timing.
 */
async function metaWindowOpen(
  db: SupabaseClient,
  conversationId: string | null,
  channelId: string
): Promise<boolean | null> {
  if (!conversationId) return false;
  const { data, error } = await db
    .from('messages')
    .select('created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .eq('channel_id', channelId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) return null;
  if (!data) return false;
  return serviceWindowOpen((data as { created_at?: string }).created_at);
}

const windowLookupFailed = () =>
  new NotifyError(
    'window_lookup_failed',
    "The customer's last message to the Meta number could not be read, so it is unknown whether the 24-hour window is open. Nothing was sent — retry later with the same idempotency_key.",
    503
  );

const TEMPLATE_PROBLEMS: Record<CompassTemplateProblem, string> = {
  missing: 'is not on this account',
  not_approved: 'is not approved by Meta yet',
  changed: 'was edited and no longer matches the Compass message',
};

/**
 * The template an update goes as outside the 24-hour window: the one
 * worded like this message, with the company and bank read out of it,
 * checked against the local row as it is now. Throws a `NotifyError`
 * (nothing sent, key retryable) when no template matches the message
 * or its row cannot be used. `windowUnknown`: the window may be open, so
 * a message no template matches is a try-again, not a refusal.
 */
async function compassTemplateSend(
  db: SupabaseClient,
  accountId: string,
  event: string | null,
  text: string,
  windowUnknown: boolean
): Promise<{ name: string; language: string; params: string[] }> {
  const hit = compassTemplateFor(event, text);
  if (!hit) {
    if (windowUnknown) throw windowLookupFailed();
    throw new NotifyError(
      'no_template_for_message',
      "The customer hasn't written to the Meta number in the last 24 hours, so WhatsApp only allows an approved template, and this message matches none (only the submitted and approved messages have one, word for word). Nothing was sent.",
      409
    );
  }
  const { name, language } = hit.template;
  const resolved = await resolveTemplateRow(db, accountId, name, language);
  const problem = compassTemplateProblem(
    hit.template,
    resolved.malformed ? null : resolved.row
  );
  if (problem) {
    throw new NotifyError(
      'meta_template_unusable',
      `The WhatsApp template "${name}" ${TEMPLATE_PROBLEMS[problem]}. Nothing was sent — retry later with the same idempotency_key.`,
      409
    );
  }
  return {
    name,
    language: resolved.language,
    // Meta refuses a variable with a line break or a run of spaces.
    params: hit.params.map((p) => p.replace(/\s+/g, ' ')),
  };
}

// ---------- the submission group (170) ----------

/** Posts a status update into a submission group (SubmissionGroupService.sendSystem). */
export type CompassGroupSender = (input: {
  groupId: string;
  kind: 'status_update';
  key: string;
  text: string;
  /** Runs last before the gateway; a throw stops the send. */
  beforeGateway: (messageId: string) => Promise<void>;
}) => Promise<SystemSendResult>;

export interface NotifyDeps {
  /** Absent: never routed to a group (every notification goes 1:1). */
  groupSender?: CompassGroupSender;
}

/** No second try into a group sooner than this after one that sent nothing. */
export const GROUP_RETRY_MS = 60_000;

interface GroupCandidate {
  id: string;
  contact_id: string | null;
  /** The number that hosts the group; null once it is removed. */
  channel_id: string | null;
  wa_mode: string | null;
  wa_group_id: string | null;
  wa_closed_at: string | null;
}

const GROUP_COLUMNS =
  'id, contact_id, channel_id, wa_mode, wa_group_id, wa_closed_at';

const lookupFailed = () =>
  new NotifyError(
    'group_lookup_failed',
    "The customer's submission group could not be looked up. Nothing was sent — retry later with the same idempotency_key.",
    503
  );

/**
 * The group a text update goes into. The group whose submission_ref is the
 * request's `reference` (Compass sends the submission id there) is the
 * ONLY candidate when it exists, even if it cannot take the update: a
 * refusal there goes 1:1, never into another case's group. Only when the
 * reference names no group is the customer's newest group with a live
 * WhatsApp group used. ACTIVE and ENDED both qualify: sendSystem decides,
 * and allows a status update during 170's hold after a final-status end.
 * A read error throws (retryable) rather than sending 1:1 past a group.
 */
async function groupCandidate(
  db: SupabaseClient,
  accountId: string,
  reference: string | null,
  phone: string
): Promise<GroupCandidate | null> {
  if (reference) {
    const { data, error } = await db
      .from('submission_groups')
      .select(GROUP_COLUMNS)
      .eq('account_id', accountId)
      .eq('submission_ref', reference)
      .maybeSingle();
    if (error) throw lookupFailed();
    if (data) return data as GroupCandidate;
  }
  const contact = await readContacts(
    findExistingContact(db, accountId, sanitizePhoneForMeta(`+${phone}`))
  );
  if (!contact) return null;
  const { data, error } = await db
    .from('submission_groups')
    .select(GROUP_COLUMNS)
    .eq('account_id', accountId)
    .eq('contact_id', contact.id)
    .eq('wa_mode', 'group')
    .in('status', ['ACTIVE', 'ENDED'])
    .not('wa_group_id', 'is', null)
    .is('wa_closed_at', null)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw lookupFailed();
  return (data as GroupCandidate[] | null)?.[0] ?? null;
}

/**
 * Does this group only wait for its number, which is logged out? A status
 * that cannot be read is not "down", and a group that is closed or has no
 * WhatsApp group takes no message with its number back either: both are
 * asked, and answer for themselves.
 */
async function hostingNumberDown(
  db: SupabaseClient,
  accountId: string,
  group: GroupCandidate
): Promise<boolean> {
  const open =
    group.wa_mode === 'group' && group.wa_group_id && !group.wa_closed_at;
  if (!open || !group.channel_id) return false;
  const { data, error } = await db
    .from('whatsapp_config')
    .select('status')
    .eq('account_id', accountId)
    .eq('id', group.channel_id)
    .maybeSingle();
  return !error && !!data && isNumberDown(data as { status: string | null });
}

/** Refusals of the 1:1 way that say nothing about the customer. */
const NO_WAY_ONE_TO_ONE: ReadonlySet<string> = new Set([
  'meta_not_connected',
  'outside_service_window',
  'no_template_for_message',
  'meta_template_unusable',
]);

/** Neither way is open now, but the group's number may come back. */
const groupNumberDisconnected = (oneToOne: string) =>
  new NotifyError(
    'group_number_disconnected',
    `The WhatsApp number of the customer's submission group is disconnected, and the update could not be sent one-to-one instead (${oneToOne}). Nothing was sent — retry later with the same idempotency_key.`,
    503
  );

function groupSendFailed(): NotifyError {
  return new NotifyError(
    'group_send_failed',
    "The update could not be sent into the customer's submission group. Nothing was sent — retry later with the same idempotency_key.",
    502
  );
}

/** The group message of the last try that sent nothing, and when that was. */
type LastTry = { messageId: string | null; triedAt?: string };

/**
 * Reads the last try again: when it was, and the group WhatsApp's echo has
 * since shown it in after all, if any.
 */
async function sentAfterAll(
  db: SupabaseClient,
  last: LastTry
): Promise<GroupCandidate | null> {
  if (!last.messageId) return null;
  const { data, error } = await db
    .from('submission_group_messages')
    .select('group_id, created_at, send_status')
    .eq('id', last.messageId)
    .maybeSingle();
  if (error) throw lookupFailed();
  const message = data as {
    group_id: string;
    created_at: string;
    send_status: string | null;
  } | null;
  last.triedAt = message?.created_at;
  if (message?.send_status !== 'sent') return null;
  const { data: group, error: groupError } = await db
    .from('submission_groups')
    .select(GROUP_COLUMNS)
    .eq('id', message.group_id)
    .maybeSingle();
  if (groupError) throw lookupFailed();
  return (group as GroupCandidate | null) ?? null;
}

/**
 * Posts the update into the group. Returns where it went, or null when it
 * should go 1:1 instead: the group refused it (no WhatsApp group, closed,
 * past the hold) or its number is logged out (`numberDown`; the group is
 * not asked, so no system key is spent), and any earlier try under this key
 * is known to have sent nothing.
 *
 * 170 takes a system key once per group. The first try posts under the
 * plain key; the next one under `<key>#r<message of the last try>`, which
 * is only ever known for a try that sent nothing (`last.messageId`, kept
 * in the notification's group_message_id). A try that may have reached
 * WhatsApp leaves the row marked DELIVERY_UNCONFIRMED (`handOver`, right
 * before the gateway) and never gets here again. A 'failed' row found
 * under the key is one nobody can account for (swept after a crash, or
 * written before that mark existed): it counts as unconfirmed too.
 */
async function sendToGroup(
  db: SupabaseClient,
  accountId: string,
  send: CompassGroupSender,
  group: GroupCandidate,
  baseKey: string,
  text: string,
  last: LastTry,
  gateway: {
    handOver: (messageId: string) => Promise<void>;
    /** Nothing was sent after all. */
    refused: () => void;
    /** The group was not asked: its number is logged out. */
    numberDown: () => void;
  }
): Promise<{
  groupId: string;
  contactId: string | null;
  messageId: string | null;
} | null> {
  const delivered = (messageId: string | null) => ({
    groupId: group.id,
    contactId: group.contact_id,
    messageId,
  });
  if (last.triedAt && Date.now() - Date.parse(last.triedAt) < GROUP_RETRY_MS) {
    throw new NotifyError(
      'group_retry_too_soon',
      "The last try to post this update into the customer's submission group was less than a minute ago. Nothing was sent — retry with the same idempotency_key after a minute.",
      503
    );
  }
  if (await hostingNumberDown(db, accountId, group)) {
    gateway.numberDown();
    return null;
  }
  let result: SystemSendResult;
  try {
    result = await send({
      groupId: group.id,
      kind: 'status_update',
      key: last.messageId ? `${baseKey}#r${last.messageId}` : baseKey,
      text,
      beforeGateway: gateway.handOver,
    });
  } catch (err) {
    if (err instanceof SubmissionGroupSentNotRecordedError) {
      return delivered(err.messageId);
    }
    console.error('[compass/notify] group send failed:', err);
    if (err instanceof SubmissionGroupSendUnconfirmedError) {
      throw deliveryUnconfirmed();
    }
    if (err instanceof SubmissionGroupSystemNotSentError) {
      last.messageId = err.messageId;
      gateway.refused();
      if (err.cause instanceof NotifyError) throw err.cause;
    }
    throw groupSendFailed();
  }
  switch (result.status) {
    case 'sent':
      return delivered(result.messageId);
    case 'blocked':
      throw customerOptedOut();
    case 'refused':
      // About this call, not about the group, which may be alive.
      if (result.code === 'BAD_INPUT') throw groupSendFailed();
      last.messageId = result.messageId ?? last.messageId;
      return null;
    case 'duplicate':
      if (result.sendStatus === 'sent' || result.sendStatus === null) {
        return delivered(result.messageId);
      }
      if (result.sendStatus === 'pending') {
        throw new NotifyError(
          'in_progress',
          'This update is being sent into the submission group right now — check its status with GET before retrying',
          409
        );
      }
      if (result.sendStatus === 'blocked') throw customerOptedOut();
      // Names the group message, so that its echo can still settle this.
      await gateway.handOver(result.messageId);
      throw deliveryUnconfirmed();
  }
}

/**
 * Send one status notification. Returns the stored row; throws
 * `NotifyError` / `SendMessageError` on failure, after recording the
 * failure against the key so a retry is allowed and the admin screen
 * shows why.
 */
export async function sendCompassNotification(
  db: SupabaseClient,
  accountId: string,
  req: NotificationRequest,
  deps: NotifyDeps = {}
): Promise<NotificationOutcome> {
  const claimed = await claim(db, accountId, req);
  if ('duplicateOf' in claimed) {
    return {
      notification: serializeNotification(claimed.duplicateOf),
      duplicate: true,
      contactCreated: false,
      conversationCreated: false,
    };
  }
  const notificationId = claimed.id;

  // The `updated_at` this request last wrote. Every write below matches
  // it: a row another request took over after STALE_CLAIM_MS carries that
  // request's stamp, and is left alone (`claimLost`).
  let token = claimed.token;
  let claimLost = false;

  // Retried once: an outcome that is not stored leaves the row marked
  // DELIVERY_UNCONFIRMED.
  const record = async (fields: Record<string, unknown>): Promise<boolean> => {
    const stamp = stampAfter(token);
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { data, error } = await db
        .from('compass_notifications')
        .update({ ...fields, updated_at: stamp })
        .eq('id', notificationId)
        // `stamp` too on the second attempt: the first may be stored and
        // its answer lost. Not on the first: the request that took the row
        // over may have written it in this very millisecond.
        .in('updated_at', attempt === 1 ? [token] : [token, stamp])
        .select('id');
      if (!error) {
        if (!data || data.length === 0) {
          claimLost = true;
          return false;
        }
        token = stamp;
        return true;
      }
      console.error('[compass/notify] could not record outcome:', error);
    }
    return false;
  };

  // Compare-and-set: a claim taken over, or already handed over, is not
  // handed over twice.
  const markHandedToGateway = async (inGroup?: {
    submission_group_id: string;
    group_message_id: string;
    contact_id: string | null;
  }) => {
    const stamp = stampAfter(token);
    const { data, error } = await db
      .from('compass_notifications')
      .update({
        error_code: DELIVERY_UNCONFIRMED,
        error_message: DELIVERY_UNCONFIRMED_MESSAGE,
        ...inGroup,
        updated_at: stamp,
      })
      .eq('id', notificationId)
      .eq('updated_at', token)
      .eq('status', 'sending')
      .is('error_code', null)
      .select('id');
    if (error) {
      throw new NotifyError(
        'internal',
        'Failed to record the notification. Nothing was sent.',
        500
      );
    }
    if (!data || data.length === 0) {
      claimLost = true;
      throw sendInProgress();
    }
    token = stamp;
  };

  // Once the gateway has accepted the message, a later failure must
  // not free the key for a retry — that would be the double send the
  // key exists to prevent.
  let handedToGateway = false;
  let accepted = false;
  let groupNumberDown = false;
  // The group message of the last try that sent nothing; kept on the row
  // (without the group, which only a marked row names) for the next one.
  const lastTry: LastTry = { messageId: claimed.lastGroupMessage };
  try {
    let phone = req.to;
    let name = req.name;
    if (req.compassId) {
      const { data: customer, error } = await db
        .from('compass_contacts')
        .select('name, phone')
        .eq('account_id', accountId)
        .eq('compass_id', req.compassId)
        .maybeSingle();
      if (error) {
        throw new NotifyError(
          'compass_contact_lookup_failed',
          'The Compass customer could not be looked up. Nothing was sent — retry later with the same idempotency_key.',
          503
        );
      }
      if (!customer) {
        throw new NotifyError(
          'compass_contact_not_found',
          `No synced Compass customer has compass_id "${req.compassId}". Sync it first, or pass 'to'.`,
          404
        );
      }
      name = name ?? (customer.name as string | null);
      if (!phone) {
        // The synced phone is re-checked: a row stored before the sync
        // enforced the CRM-wide rule (a 9-digit local number, say) would
        // otherwise be created as a contact and "sent" to a JID that is
        // nobody. `to` was checked when the request was parsed.
        const synced = normalizeCompassPhone(customer.phone);
        if (!synced.ok) {
          throw new NotifyError(
            'invalid_phone',
            `Compass customer "${req.compassId}" has a synced phone that is not a valid international number (${synced.error}). Re-sync it with the country code, or pass 'to'.`,
            422
          );
        }
        phone = synced.phone;
      }
    }
    if (!phone) {
      throw new NotifyError(
        'no_phone',
        `Compass customer "${req.compassId}" has no phone number on file. Sync one, or pass 'to'.`,
        422
      );
    }
    if (phone !== req.to) {
      await record({ phone });
      if (claimLost) throw sendInProgress();
    }

    // 170: a text update goes ONLY into the customer's submission group
    // when there is a live one; it is sent from the group's own number,
    // so this runs before the Meta number check. While that number is
    // logged out the update goes 1:1 on the Meta number instead. Media
    // stays 1:1 (the group send is text-only).
    if (deps.groupSender && req.type === 'text' && req.text) {
      const already = await sentAfterAll(db, lastTry);
      const group =
        already ?? (await groupCandidate(db, accountId, req.reference, phone));
      const inGroup = already
        ? {
            groupId: already.id,
            contactId: already.contact_id,
            messageId: lastTry.messageId,
          }
        : group
          ? await sendToGroup(
              db,
              accountId,
              deps.groupSender,
              group,
              `compass:${req.idempotencyKey}`,
              req.text,
              lastTry,
              {
                handOver: async (messageId) => {
                  await markHandedToGateway({
                    submission_group_id: group.id,
                    group_message_id: messageId,
                    contact_id: group.contact_id,
                  });
                  handedToGateway = true;
                },
                refused: () => {
                  handedToGateway = false;
                },
                numberDown: () => {
                  groupNumberDown = true;
                },
              }
            )
          : null;
      if (inGroup) {
        accepted = true;
        const outcome = {
          status: 'sent',
          error_code: null,
          error_message: null,
          submission_group_id: inGroup.groupId,
          group_message_id: inGroup.messageId,
          contact_id: inGroup.contactId,
          message_id: null,
          conversation_id: null,
        };
        const recorded = await record(outcome);
        if (req.compassId && inGroup.contactId) {
          await db
            .from('compass_contacts')
            .update({ contact_id: inGroup.contactId })
            .eq('account_id', accountId)
            .eq('compass_id', req.compassId);
        }
        const row = await loadNotification(db, accountId, {
          id: notificationId,
        }).catch(() => null);
        return {
          notification: serializeNotification(
            (row && !recorded ? { ...row, ...outcome } : row) ?? {
              id: notificationId,
              idempotency_key: req.idempotencyKey,
              status: 'sent',
              submission_group_id: inGroup.groupId,
            }
          ),
          duplicate: false,
          contactCreated: false,
          conversationCreated: false,
        };
      }
    }

    const contact = await consentingContact(db, accountId, phone);

    // Checked before a contact or chat is created, so a missing channel
    // leaves nothing behind. The send core re-checks (requireProvider).
    const meta = await metaNumberFor(db, accountId, contact);
    if (!meta) {
      throw new NotifyError(
        'meta_not_connected',
        'No Meta WhatsApp Cloud API number is connected. Status notifications are only sent on the Meta number — connect it in Settings → WhatsApp. Nothing was sent.',
        409
      );
    }
    if (meta.channel.status === 'disconnected') {
      throw new NotifyError(
        'meta_not_connected',
        'The Meta WhatsApp number is marked disconnected. Nothing was sent — retry later with the same idempotency_key.',
        409
      );
    }

    // Free text inside the customer's 24-hour window; outside it, the
    // approved template worded like the message, and media cannot go. Decided
    // before the chat is created, so a refusal leaves nothing behind.
    const windowOpen = meta.chatUnread
      ? null
      : await metaWindowOpen(db, meta.conversationId, meta.channel.id);
    let template: { name: string; language: string; params: string[] } | null =
      null;
    if (!windowOpen) {
      if (req.type !== 'text' || !req.text) {
        if (windowOpen === null) throw windowLookupFailed();
        throw new NotifyError(
          'outside_service_window',
          "The customer hasn't written to the Meta number in the last 24 hours, so WhatsApp only allows a template, and an image or document cannot be sent that way. Nothing was sent.",
          409
        );
      }
      template = await compassTemplateSend(
        db,
        accountId,
        req.event,
        req.text,
        windowOpen === null
      );
    }

    const resolved = await readContacts(
      resolveConversationByPhone(db, accountId, `+${phone}`, name, {
        renameExisting: false,
      })
    );

    const sent = await sendMessageToConversation(db, accountId, {
      conversationId: resolved.conversationId,
      ...(template
        ? {
            messageType: 'template',
            templateName: template.name,
            templateLanguage: template.language,
            templateParams: template.params,
          }
        : {
            messageType: req.type,
            contentText: req.text,
            mediaUrl: req.mediaUrl,
            filename: req.filename,
          }),
      surface: 'api',
      provider: 'meta',
      requireProvider: true,
      pauseActiveFlows: false,
      beforeGateway: async () => {
        await markHandedToGateway();
        handedToGateway = true;
      },
    });

    accepted = true;
    const outcome = {
      status: 'sent',
      error_code: null,
      error_message: null,
      message_id: sent.messageId,
      conversation_id: resolved.conversationId,
      contact_id: resolved.contactId,
      ...(lastTry.messageId ? { group_message_id: null } : {}),
    };
    const recorded = await record(outcome);

    if (req.compassId) {
      await db
        .from('compass_contacts')
        .update({ contact_id: resolved.contactId })
        .eq('account_id', accountId)
        .eq('compass_id', req.compassId);
    }

    // Migration 249: a CRM contact Compass created, or one it linked to
    // a synced customer (compass_id), came from Compass. Fills an empty
    // source only, so a source someone already set stays; never throws.
    if (resolved.contactCreated || req.compassId) {
      await setLeadSourceIfEmpty(db, {
        accountId,
        contactId: resolved.contactId,
        capture: { source: 'compass', detail: {} },
      });
    }

    // Migration 236: with the account's Compass assignment switch on, a
    // chat nobody holds goes to the case's agent and is shared with its
    // coordinator. Off (the default), this is one settings read and
    // nothing else. After the send is recorded; never throws.
    await assignFromCompassCase(db, accountId, {
      conversationId: resolved.conversationId,
      contactId: resolved.contactId,
      reference: req.reference,
    });

    // Sent: a failed read is not this request's failure.
    const row = await loadNotification(db, accountId, {
      id: notificationId,
    }).catch(() => null);
    return {
      notification: serializeNotification(
        row
          ? // Sent, even when the row could not be told so.
            recorded
            ? row
            : { ...row, ...outcome }
          : {
              id: notificationId,
              idempotency_key: req.idempotencyKey,
              status: 'sent',
            }
      ),
      duplicate: false,
      contactCreated: resolved.contactCreated,
      conversationCreated: resolved.conversationCreated,
    };
  } catch (thrown) {
    // The row belongs to the request that took the claim over.
    if (claimLost) throw thrown;
    const err =
      groupNumberDown &&
      !handedToGateway &&
      (thrown instanceof NotifyError || thrown instanceof SendMessageError) &&
      NO_WAY_ONE_TO_ONE.has(thrown.code)
        ? groupNumberDisconnected(thrown.code)
        : thrown;
    const code =
      err instanceof NotifyError || err instanceof SendMessageError
        ? err.code
        : 'internal';
    const message =
      err instanceof NotifyError || err instanceof SendMessageError
        ? err.message
        : 'Internal error';
    // The send core throws `db_error` only AFTER the gateway accepted
    // the message (persisting it failed). The customer has it; keep
    // the key spent.
    const delivered =
      accepted ||
      (handedToGateway &&
        err instanceof SendMessageError &&
        err.code === 'db_error');
    // A timeout or a gateway 5xx may have reached the customer.
    if (
      handedToGateway &&
      !delivered &&
      !(err instanceof SendMessageError && err.definite)
    ) {
      console.error('[compass/notify] send outcome unconfirmed:', code);
      await record({
        status: 'failed',
        error_code: DELIVERY_UNCONFIRMED,
        error_message: DELIVERY_UNCONFIRMED_MESSAGE,
      });
      throw deliveryUnconfirmed();
    }
    await record({
      status: delivered ? 'sent' : 'failed',
      error_code: code,
      error_message: message,
      ...(!delivered && lastTry.messageId
        ? { submission_group_id: null, group_message_id: lastTry.messageId }
        : {}),
    });
    throw err;
  }
}
