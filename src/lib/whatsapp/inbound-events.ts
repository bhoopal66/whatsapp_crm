/**
 * One queued inbound event (migration 264) turned into CRM state: the
 * shared processor of the three webhook routes and of the cron that
 * retries. Everything it calls is idempotent on the gateway's message id,
 * so processing an event twice is safe.
 *
 * Never throws; answers the outcome to settle the event with. A reason is
 * a fixed phrase plus an error code, never customer text.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { processGroupFile } from '@/lib/desk/group-intake';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  applyGroupStatuses,
  persistGroupMessages,
  type GroupChannel,
  type GroupInboundMessage,
} from '@/lib/groups/inbound';
import { personalGroupDiscoverer } from '@/lib/groups/personal-discovery';
import {
  copyGroupMessageMedia,
  hasGroupFile,
  ownCopyOfGroupFile,
} from '@/lib/groups/inbound-media';
import {
  recordSubmissionGroupInbound,
  settleOwnNumberEcho,
} from '@/lib/submission-groups/inbound';
import { submissionInboundHooks } from '@/lib/submission-groups/inbound-hooks';
import { recordFromOwnPhone } from '@/lib/submission-groups/own-phones';
import { SubmissionGroupStore } from '@/lib/submission-groups/store';
import type { WhatsAppChannel } from './channels';
import { decrypt } from './encryption';
import type { NormalizedInboundMessage, NormalizedStatus } from './inbound';
import { InboundPersistError } from './inbound-persist-error';
import { handleStatusUpdate, processMessage } from './inbound-pipeline';
import { isLateMessage } from './late-message';
import type { NormalizedOpenWAOwnSend } from './openwa-webhook';
import { persistOwnSend, resolveOpenWALidPhone } from './own-send';
import { logPersonalDrop, mayRecordFor } from './personal-owner';
import {
  sanitizePayload,
  type InboundEvent,
  type InboundOutcome,
} from './webhook-inbox';

// ---------- Keys: what makes an event the same event ----------

/**
 * An event's key in the queue. The routes and the reader of missed messages
 * (missed-read.ts) build it here, so that a message both of them hand in is
 * worked once. `configId` is the authenticated row's id, never the payload's.
 */
export const inboundKey = {
  message: (provider: 'whapi' | 'openwa', configId: string, id: string) =>
    `${provider}:${configId}:${id}`,
  group: (provider: 'whapi' | 'openwa', configId: string, id: string) =>
    `${provider}:group:${configId}:${id}`,
  ownSend: (configId: string, id: string) => `openwa:own:${configId}:${id}`,
};

// ---------- Payloads, one shape per kind ----------

/** `fanOut: false` only for a sender over the webhook rate limit. */
export function messagePayload(
  message: NormalizedInboundMessage,
  overLimit = false
): { message: NormalizedInboundMessage; fanOut?: false } {
  return overLimit ? { message, fanOut: false } : { message };
}

export function statusPayload(status: NormalizedStatus) {
  return { status };
}

export function ownSendPayload(ownSend: NormalizedOpenWAOwnSend) {
  return { ownSend };
}

export function groupMessagePayload(message: GroupInboundMessage) {
  return { message };
}

// ---------- Channel ----------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type InboundConfigRow = any;

/**
 * The channel a `whatsapp_config` row stands for, as each webhook route
 * shapes it. Decrypts the token, so it can throw.
 */
export function inboundChannel(
  provider: WhatsAppChannel['provider'],
  config: InboundConfigRow
): WhatsAppChannel {
  const personal = provider === 'openwa' && config.is_personal === true;
  return {
    id: config.id,
    accountId: config.account_id,
    provider,
    label: config.label ?? null,
    phoneNumberId: config.phone_number_id,
    wabaId: config.waba_id ?? null,
    accessToken: decrypt(config.access_token),
    appSecret: null,
    // A Meta number is primary only when it says so; the other two unless
    // they say otherwise.
    isPrimary:
      provider === 'meta'
        ? config.is_primary === true
        : config.is_primary !== false,
    mirrorInboundMedia: config.mirror_inbound_media !== false,
    status: config.status ?? 'connected',
    isPersonal: personal,
    personalUserId: personal ? (config.user_id ?? null) : null,
  };
}

// ---------- Processor ----------

export interface InboundEventDeps {
  /** Service role. */
  admin?: SupabaseClient;
  /**
   * The authenticated `whatsapp_config` row, when the caller holds it. The
   * drain passes nothing: it is read by the event's number and account.
   */
  config?: InboundConfigRow;
  /**
   * Background work of a message, as for `processMessage`: the caller
   * awaits it after its loop. Without it, it is awaited here.
   */
  later?: Promise<unknown>[];
  /** The queue's attempt counter: above 1 this event already ran once. */
  attempt?: number;
}

const DONE: InboundOutcome = { outcome: 'done' };
const KNOWN: InboundOutcome = { outcome: 'done', known: true };
const failed = (reason: string): InboundOutcome => ({
  outcome: 'failed',
  reason,
});
const UNREADABLE = failed('payload is not readable');
const NO_CREDENTIALS = failed('number credentials could not be decrypted');

/** An error's code or class; its message may quote the customer. */
function errorTag(error: unknown): string {
  if (error instanceof InboundPersistError) {
    return error.code ? `${error.stage} ${error.code}` : error.stage;
  }
  const e = error as { code?: unknown; name?: unknown } | null;
  for (const tag of [e?.code, e?.name]) {
    if (typeof tag === 'string' && /^\w{1,40}$/.test(tag)) return tag;
  }
  return 'unknown error';
}

export async function processInboundEvent(
  event: InboundEvent,
  deps: InboundEventDeps = {}
): Promise<InboundOutcome> {
  let result: InboundOutcome;
  try {
    // Postgres refuses U+0000 and half surrogates in any text column, not
    // only in the queue: the first try works on the same copy a retry gets.
    result = await run(
      { ...event, payload: sanitizePayload(event.payload) },
      deps
    );
  } catch (error) {
    result = failed(`${event.kind} failed: ${errorTag(error)}`);
  }
  if (result.outcome === 'failed') {
    console.error(
      `[inbound-events] ${event.provider} ${event.kind} on ${event.channel}: ${result.reason}`
    );
  }
  return result;
}

async function run(
  event: InboundEvent,
  deps: InboundEventDeps
): Promise<InboundOutcome> {
  const admin = deps.admin ?? supabaseAdmin();

  let config = deps.config;
  if (!config) {
    const { data, error } = await admin
      .from('whatsapp_config')
      .select('*')
      .eq('id', event.channel)
      .eq('account_id', event.accountId)
      .eq('provider', event.provider)
      .maybeSingle();
    if (error) return failed(`number read failed: ${errorTag(error)}`);
    if (!data) return failed('number not found');
    config = data;
  }
  // A row handed in for another number would file the event under it.
  if (config.id !== event.channel || config.account_id !== event.accountId) {
    return failed('number does not match the event');
  }
  // A personal number whose owner left records nothing, and an event
  // queued before they did is dropped too. An unreadable owner throws,
  // and the event is retried.
  if (!(await mayRecordFor(admin, config))) {
    logPersonalDrop(config.id, event.kind);
    return KNOWN;
  }

  const payload = (event.payload ?? {}) as Record<string, unknown>;
  switch (event.kind) {
    case 'message':
      return runMessage(event, config, payload, deps);
    case 'status':
      return runStatus(event, admin, config, payload);
    case 'own_send':
      return runOwnSend(event, admin, config, payload);
    case 'group_message':
      return runGroupMessage(event, admin, config, payload, deps);
    default: {
      const unknown: never = event.kind;
      return failed(`unknown kind ${String(unknown).slice(0, 40)}`);
    }
  }
}

/** Null when the stored token does not decrypt (a rotated ENCRYPTION_KEY). */
function channelOrNull(
  event: InboundEvent,
  config: InboundConfigRow
): WhatsAppChannel | null {
  try {
    return inboundChannel(event.provider, config);
  } catch {
    return null;
  }
}

async function runMessage(
  event: InboundEvent,
  config: InboundConfigRow,
  payload: Record<string, unknown>,
  deps: InboundEventDeps
): Promise<InboundOutcome> {
  const message = payload.message as NormalizedInboundMessage | undefined;
  if (!message?.id) return UNREADABLE;
  const channel = channelOrNull(event, config);
  if (!channel) return NO_CREDENTIALS;
  const stored = await processMessage(
    message,
    event.accountId,
    config.user_id,
    channel,
    deps.later,
    {
      onPersistFailure: 'throw',
      // Over the sender's limit: kept in the inbox, answered by nothing.
      ...(payload.fanOut === false ? { fanOut: false } : {}),
      ...((deps.attempt ?? 1) > 1 ? { retry: true } : {}),
    }
  );
  return stored ? DONE : KNOWN;
}

async function runStatus(
  event: InboundEvent,
  admin: SupabaseClient,
  config: InboundConfigRow,
  payload: Record<string, unknown>
): Promise<InboundOutcome> {
  const status = payload.status as NormalizedStatus | undefined;
  if (!status?.messageId) return UNREADABLE;
  const own = await handleStatusUpdate(status, event.accountId);
  // A 1:1 receipt matches no group row and a group's no `messages` row, so
  // every receipt goes to both.
  const groupMoved = carriesGroups(event)
    ? await applyGroupStatuses(admin, groupChannel(config), [status])
    : 0;
  if (own.failed) return failed('receipt not applied');
  // A repeated group receipt moves no row and so reads as unmatched, which
  // costs two cheap retries and no bell.
  return own.matched || groupMoved > 0 ? DONE : { outcome: 'unmatched' };
}

async function runOwnSend(
  event: InboundEvent,
  admin: SupabaseClient,
  config: InboundConfigRow,
  payload: Record<string, unknown>
): Promise<InboundOutcome> {
  // Filed only on a personal number; a company number's are already rows.
  if (event.provider !== 'openwa' || config.is_personal !== true) return DONE;
  const own = payload.ownSend as NormalizedOpenWAOwnSend | undefined;
  if (!own?.id) return UNREADABLE;
  const channel = channelOrNull(event, config);
  if (!channel) return NO_CREDENTIALS;
  const peerPhone =
    own.peerPhone ??
    (own.peerLid
      ? await resolveOpenWALidPhone({
          apiKey: channel.accessToken,
          sessionId: channel.phoneNumberId,
          lid: own.peerLid,
        })
      : null);
  if (!peerPhone) {
    console.warn('[inbound-events] own send to a peer with no phone number');
    // A lid the gateway has not learned yet gets `unmatched`'s two short
    // retries, and never a bell; with no lid there is nothing to learn.
    return own.peerLid ? { outcome: 'unmatched' } : DONE;
  }
  const filed = await persistOwnSend(
    admin,
    channel,
    {
      id: own.id,
      peerPhone,
      text: own.text,
      timestamp: own.timestamp,
      // Absent on a payload queued before they existed: filed as text.
      kind: own.kind,
      caption: own.caption,
      media: own.media,
      location: own.location,
    },
    { onPersistFailure: 'throw' }
  );
  return filed === 'inserted' ? DONE : KNOWN;
}

/** Meta's groups are deal rooms (their own path); a personal number has none. */
function carriesGroups(event: InboundEvent): boolean {
  switch (event.provider) {
    case 'whapi':
      return true;
    // A personal number's groups too (388): read and reply only.
    case 'openwa':
      return true;
    case 'meta':
      return false;
    default: {
      const unknown: never = event.provider;
      throw new Error(`Unknown provider: ${String(unknown)}`);
    }
  }
}

function groupChannel(config: InboundConfigRow): GroupChannel {
  return {
    id: config.id,
    accountId: config.account_id,
    wabaId: config.waba_id ?? null,
  };
}

/** Who is behind a hidden id, asked on the OpenWA number that saw it; Whapi has no such question. */
export function openWAPhoneOf(
  provider: InboundEvent['provider'],
  config: InboundConfigRow
): ((lid: string) => Promise<string | null>) | undefined {
  if (provider !== 'openwa') return undefined;
  return async (lid) => {
    try {
      const { accessToken, phoneNumberId } = inboundChannel(provider, config);
      return await resolveOpenWALidPhone({
        apiKey: accessToken,
        sessionId: phoneNumberId,
        lid,
      });
    } catch {
      // The number's key cannot be read.
      return null;
    }
  };
}

async function runGroupMessage(
  event: InboundEvent,
  admin: SupabaseClient,
  config: InboundConfigRow,
  payload: Record<string, unknown>,
  deps: InboundEventDeps
): Promise<InboundOutcome> {
  const message = payload.message as GroupInboundMessage | undefined;
  if (!message?.id) return UNREADABLE;
  if (event.provider === 'meta') return failed('group message on Meta');
  if (!carriesGroups(event)) return DONE;

  const channel = groupChannel(config);
  let error: string | null = null;
  let stored = 0;
  const settled = () => (error ? failed(error) : stored > 0 ? DONE : KNOWN);
  // What this person sent into a submission group from their own number. First,
  // because the group's number gets the message too and knows it by this id.
  if (
    event.provider === 'openwa' &&
    config.is_personal === true &&
    message.fromMe
  ) {
    try {
      await settleOwnNumberEcho(
        new SubmissionGroupStore(admin),
        { accountId: config.account_id, userId: config.user_id },
        message
      );
    } catch (e) {
      error = `own group send failed: ${errorTag(e)}`;
    }
  }
  try {
    const kept = await persistGroupMessages(
      admin,
      channel,
      [message],
      // A group the person's phone was already in is learnt from OpenWA.
      event.provider === 'openwa' && config.is_personal === true
        ? {
            discoverUnknown: personalGroupDiscoverer(admin, channel, () => {
              const ch = inboundChannel(event.provider, config);
              return { sessionId: ch.phoneNumberId, apiKey: ch.accessToken };
            }),
          }
        : {}
    );
    stored += kept.stored;
  } catch (e) {
    error = `group message failed: ${errorTag(e)}`;
  }
  // The file's bytes, once the row is stored. Never throws, so the event
  // settles the same whether or not the copy works; a retry finds our link
  // on the row and copies nothing.
  // Then the case desk, which reads the copy's link (both never throw). A
  // submission group's message has no row here, and its mirror is never
  // linked, so neither is filed.
  let copied: Promise<unknown> = Promise.resolve();
  if (!error && hasGroupFile(message)) {
    const loadChannel = () => inboundChannel(event.provider, config);
    copied = copyGroupMessageMedia(admin, loadChannel, message).then(() =>
      processGroupFile({ admin, channel, loadChannel }, message)
    );
    if (deps.later) deps.later.push(copied);
    else await copied;
  }
  // While a submission's own number is down, its page gets the message from
  // this phone. What is not done here the cron does.
  if (
    !error &&
    deps.later &&
    event.provider === 'openwa' &&
    config.is_personal === true
  )
    deps.later.push(
      copied.then(() =>
        recordFromOwnPhone(admin, {
          accountId: channel.accountId,
          waGroupId: message.waGroupId,
        })
      )
    );
  // A personal number hosts no submission group.
  if (config.is_personal === true) return settled();

  // Submission groups are not in `whatsapp_groups`. Both writes are
  // idempotent on (group, message id), so each runs whatever the other did.
  const after = submissionInboundHooks(admin, {
    channel: () => inboundChannel(event.provider, config),
    // Which asks the customer in the group: not about a file that came late.
    intake: !isLateMessage(message.sentAt, Date.now()),
  });
  try {
    const sg = await recordSubmissionGroupInbound(
      new SubmissionGroupStore(admin),
      channel,
      [message],
      {
        ...after.hooks,
        phoneOf: openWAPhoneOf(event.provider, config),
        // Before the write, so the row and the hooks carry our link; a
        // number that cannot be loaded keeps the gateway's.
        copyMedia: async (m) => {
          let number: WhatsAppChannel;
          try {
            number = inboundChannel(event.provider, config);
          } catch (e) {
            console.warn(
              `[submission-groups] no media copy for inbound ${m.id}: ${errorTag(e)}`
            );
            return null;
          }
          return ownCopyOfGroupFile(number, m);
        },
      }
    );
    stored += sg.recorded;
    if (sg.failed > 0) error ??= 'submission group message failed';
  } catch (e) {
    error ??= `submission group message failed: ${errorTag(e)}`;
  } finally {
    await after.run();
  }
  return settled();
}
