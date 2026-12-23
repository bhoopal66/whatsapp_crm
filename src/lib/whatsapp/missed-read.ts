/**
 * What a number's gateway holds of the time the number was down, as the
 * events the webhook routes would have recorded for it (missed-messages.ts
 * files them). Reads only: nothing here writes a row, and nothing is sent.
 *
 * Whapi answers for a stretch of time, all chats at once. OpenWA has no such
 * list: its chats are listed, and the history of each one that moved since is
 * read. Both go through the live normalisers, so a message that comes this
 * way is filed as if it had just been delivered.
 *
 * Left out: what the CRM already has (by WhatsApp's own key, `knownKey`),
 * groups it does not keep, reactions (a state, not a message), and, as on
 * live traffic, what a company number's phone sent itself.
 *
 * Message ids spell out phone numbers: nothing here is logged with one.
 */

import {
  extractWhapiGroupMessages,
  type GroupInboundMessage,
} from '@/lib/groups/inbound';

import type { WhatsAppChannel } from './channels';
import type { NormalizedInboundMessage } from './inbound';
import {
  groupMessagePayload,
  inboundKey,
  messagePayload,
  ownSendPayload,
} from './inbound-events';
import { messageKey } from './message-key';
import { mirrorInboundMedia, type MirrorStorage } from './mirror-inbound-media';
import {
  OpenWAError,
  getChatHistory,
  getContactPhone,
  listChats,
  toOpenWAMediaId,
  type OpenWAHistoryMedia,
  type OpenWAHistoryMessage,
} from './openwa-api';
import {
  normalizeOpenWAWebhook,
  type NormalizedOpenWAOwnSend,
} from './openwa-webhook';
import { decodeInline, historyContentType } from './personal-media-recovery';
import type { InboundEvent, InboundEventKind } from './webhook-inbox';
import {
  normalizeWhapiWebhook,
  type RawWhapiWebhookPayload,
} from './whapi-webhook';

export interface MissedJob {
  channel: WhatsAppChannel;
  /** Only what was written between these two. */
  fromMs: number;
  toMs: number;
  /**
   * `knownKey` of the one-to-one messages the CRM has on this number and, for
   * a company number, of what customers wrote on any other: a phone keeps the
   * chats of a number that was on it before (475).
   */
  messages: ReadonlySet<string>;
  /** And of the messages in this number's groups. */
  groupMessages: ReadonlySet<string>;
  /** WhatsApp ids of this number's groups that the CRM keeps. */
  groups: ReadonlySet<string>;
  /** At a number's first reading: a message whose file cannot be had yet is left for the second, a quarter of an hour later. */
  filesMayWait: boolean;
}

export interface MissedMessage {
  atMs: number;
  /** Digits of who wrote it (of the other side, for an own send); null when WhatsApp hides the number. */
  phone: string | null;
  event: InboundEvent;
  /** It had a file, and comes without it. */
  withoutFile?: boolean;
}

/** `false_<chat>_<KEY>`; a group's has the sender after it. */
const OPENWA_ID = /^(?:true|false)_([^_]+)_([^_]+)(?:_|$)/;

/**
 * WhatsApp's own key of a message. A gateway writes the chat or a suffix
 * around it, and after a new scan the same chat can go by another id
 * (`@c.us`, `@lid`), so two ids are compared by what is in the middle.
 */
export function knownKey(id: string): string {
  return messageKey(id) ?? OPENWA_ID.exec(id)?.[2].toUpperCase() ?? id;
}

function eventOf(
  job: MissedJob,
  eventKey: string,
  kind: InboundEventKind,
  payload: unknown
): InboundEvent {
  const { channel } = job;
  return {
    accountId: channel.accountId,
    channel: channel.id,
    provider: channel.provider,
    eventKey,
    kind,
    payload,
  };
}

function oneToOne(
  job: MissedJob,
  provider: 'whapi' | 'openwa',
  m: NormalizedInboundMessage
): MissedMessage {
  return {
    atMs: Number(m.timestamp) * 1000,
    phone: m.from,
    event: eventOf(
      job,
      inboundKey.message(provider, job.channel.id, m.id),
      'message',
      messagePayload(m)
    ),
  };
}

function inGroup(
  job: MissedJob,
  provider: 'whapi' | 'openwa',
  m: GroupInboundMessage
): MissedMessage {
  return {
    atMs: Date.parse(m.sentAt),
    phone: m.senderWaId && !m.senderWaId.includes('@') ? m.senderWaId : null,
    event: eventOf(
      job,
      inboundKey.group(provider, job.channel.id, m.id),
      'group_message',
      groupMessagePayload(m)
    ),
  };
}

function ownSend(job: MissedJob, m: NormalizedOpenWAOwnSend): MissedMessage {
  return {
    atMs: Number(m.timestamp) * 1000,
    phone: m.peerPhone,
    event: eventOf(
      job,
      inboundKey.ownSend(job.channel.id, m.id),
      'own_send',
      ownSendPayload(m)
    ),
  };
}

const inTime = (job: MissedJob, atMs: number): boolean =>
  atMs >= job.fromMs && atMs <= job.toMs;

const oldestFirst = (list: MissedMessage[]): MissedMessage[] =>
  list.sort((a, b) => a.atMs - b.atMs);

/** The missed ones among items of `GET /messages/list`, oldest first. Pure. */
export function missedOnWhapi(
  job: MissedJob,
  items: readonly unknown[]
): MissedMessage[] {
  const body = { messages: items } as RawWhapiWebhookPayload;
  return oldestFirst([
    ...normalizeWhapiWebhook(body)
      .messages.filter(
        (m) => m.type !== 'reaction' && !job.messages.has(knownKey(m.id))
      )
      .map((m) => oneToOne(job, 'whapi', m)),
    ...extractWhapiGroupMessages(body)
      .filter(
        (m) =>
          job.groups.has(m.waGroupId) && !job.groupMessages.has(knownKey(m.id))
      )
      .map((m) => inGroup(job, 'whapi', m)),
  ]).filter((m) => inTime(job, m.atMs));
}

// ---------- OpenWA ----------

const CHAT_PAGE = 1000;
/** A phone with more chats than this is listed no further. */
const MAX_CHAT_PAGES = 20;
/** The gateway's ceiling without `deep`, and with files. */
const HISTORY_MAX = 100;
/** Then `deep`, for a chat that said more than that meanwhile. */
const DEEP_LIMITS = [500, 2000];
const READ_MS = 30_000;
/** Files come inline, up to 25 MiB in one answer. */
const FILES_MS = 60_000;

function credentials(channel: WhatsAppChannel) {
  return { apiKey: channel.accessToken, sessionId: channel.phoneNumberId };
}

/**
 * Whether the linked phone holds one of these messages, which came on this
 * number before it went down: then it is still the same phone.
 */
export async function holdsOneOf(
  channel: WhatsAppChannel,
  ids: readonly string[]
): Promise<boolean> {
  for (const id of ids) {
    const chatId = OPENWA_ID.exec(id)?.[1];
    if (!chatId) continue;
    let history: OpenWAHistoryMessage[];
    try {
      history = await getChatHistory({
        ...credentials(channel),
        chatId,
        limit: HISTORY_MAX,
        timeoutMs: READ_MS,
      });
    } catch (err) {
      if (!unfinished(err)) throw err;
      continue;
    }
    const key = knownKey(id);
    if (history.some((m) => knownKey(m.id) === key)) return true;
  }
  return false;
}

/** The chats that moved since the number went down, newest first. */
export async function chatsToRead(job: MissedJob): Promise<string[]> {
  const out: string[] = [];
  for (let page = 0; page < MAX_CHAT_PAGES; page++) {
    const chats = await listChats({
      ...credentials(job.channel),
      limit: CHAT_PAGE,
      offset: page * CHAT_PAGE,
      timeoutMs: READ_MS,
    });
    for (const c of chats) {
      if (c.timestamp === null || c.timestamp * 1000 < job.fromMs) continue;
      const kept =
        c.isGroup || c.kind === 'group'
          ? // A personal number's groups are all kept (388).
            job.channel.isPersonal || job.groups.has(c.id)
          : c.kind === 'individual';
      if (kept) out.push(c.id);
    }
    if (chats.length < CHAT_PAGE) break;
  }
  return out;
}

const timeOf = (m: OpenWAHistoryMessage): number =>
  typeof m.timestamp === 'number' ? m.timestamp * 1000 : NaN;

/** A read the gateway could not finish: worth going on without. */
const unfinished = (err: unknown): boolean =>
  err instanceof OpenWAError && err.status >= 500;

/**
 * A chat's history back to when the number went down. A short answer does not
 * mean there is no more, because the gateway counts system notices and then
 * leaves them out: so it is read deeper until a message from before shows, or
 * nothing more comes. A deep read of a long chat can fail or time out; then
 * the shorter one is what there is, and the next pass asks again.
 */
async function historySince(
  job: MissedJob,
  chatId: string
): Promise<{ history: OpenWAHistoryMessage[]; whole: boolean }> {
  const read = (limit: number, deep?: boolean) =>
    getChatHistory({
      ...credentials(job.channel),
      chatId,
      limit,
      deep,
      timeoutMs: READ_MS,
    });
  const reachesBack = () => history.some((m) => timeOf(m) < job.fromMs);
  let history = await read(HISTORY_MAX);
  for (const limit of DEEP_LIMITS) {
    if (reachesBack()) break;
    let deeper: OpenWAHistoryMessage[];
    try {
      deeper = await read(limit, true);
    } catch (err) {
      if (!unfinished(err)) throw err;
      return { history, whole: false };
    }
    if (deeper.length <= history.length) return { history, whole: true };
    history = deeper;
  }
  return { history, whole: reachesBack() };
}

/** A file's name and type as the gateway gives them, and our link to its copy. */
interface StoredFile {
  media: OpenWAHistoryMedia;
  link: string | null;
}

/**
 * The files of missed messages, by message id, stored as arrival stores one.
 * The gateway keeps a file only of what it saw live, so they are read inline
 * with the history: of a chat's newest 100 messages, the oldest files first,
 * up to 25 MiB. The rest, or all when the read fails, is not among them.
 */
async function storeFiles(
  job: MissedJob,
  chatId: string,
  history: readonly OpenWAHistoryMessage[],
  missed: readonly OpenWAHistoryMessage[],
  storage: MirrorStorage
): Promise<Map<string, StoredFile>> {
  const files = new Map<string, StoredFile>();
  const wanted = missed.filter((m) => historyContentType(m.type));
  if (wanted.length === 0) return files;
  const ids = new Set(wanted.map((m) => m.id));
  const oldest = Math.min(...wanted.map(timeOf));
  // One call answers a chat's newest messages: as many as reach back to the
  // oldest file, and a few for what was written since the first read.
  const since = history.filter((m) => timeOf(m) >= oldest).length + 5;
  let read: OpenWAHistoryMessage[];
  try {
    read = await getChatHistory({
      ...credentials(job.channel),
      chatId,
      limit: Math.min(since, HISTORY_MAX),
      includeMedia: true,
      timeoutMs: FILES_MS,
    });
  } catch (err) {
    if (!unfinished(err)) throw err;
    return files;
  }
  for (const m of read) {
    const media = m.media;
    if (!media || !ids.has(m.id)) continue;
    const link = media.data
      ? await mirrorInboundMedia({
          storage,
          accountId: job.channel.accountId,
          mediaId: toOpenWAMediaId(chatId, m.id),
          // Never fetched: `download` hands over the bytes just read.
          downloadUrl: 'openwa-history:inline',
          accessToken: job.channel.accessToken,
          download: async ({ maxBytes }) => decodeInline(media, maxBytes),
          mimeType: media.mimetype,
          fileSize: media.sizeBytes,
          fileName: media.filename,
          messageTimestamp: String(m.timestamp ?? ''),
        })
      : null;
    files.set(m.id, { media: { ...media, data: undefined }, link });
  }
  return files;
}

export interface MissedInChat {
  /** Oldest first. */
  messages: MissedMessage[];
  /** False when the chat may hold more of that time than is here. */
  whole: boolean;
}

/** The missed messages of one chat of an OpenWA number. */
export async function missedInChat(
  job: MissedJob,
  chatId: string,
  storage: MirrorStorage
): Promise<MissedInChat> {
  const { channel } = job;
  const { history, whole } = await historySince(job, chatId);
  const group = chatId.endsWith('@g.us');
  const known = group ? job.groupMessages : job.messages;
  const missed = history.filter(
    (m) =>
      inTime(job, timeOf(m)) &&
      !known.has(knownKey(m.id)) &&
      // What the phone sent one to one is filed on a personal number only.
      (group || !m.fromMe || channel.isPersonal)
  );
  if (missed.length === 0) return { messages: [], whole };

  // Somebody WhatsApp shows by a hidden id: the gateway may know the number.
  // Asked once for the chat: filed without it, each message the phone sent
  // would ask by itself, and is lost when the gateway's request limit refuses.
  const hidden =
    chatId.endsWith('@lid') && missed.some((m) => m.fromMe || !m.senderPhone)
      ? await getContactPhone({
          ...credentials(channel),
          contactId: chatId,
          timeoutMs: READ_MS,
        })
      : null;
  const files = await storeFiles(job, chatId, history, missed, storage);

  const out: MissedMessage[] = [];
  let waiting = false;
  for (const m of missed) {
    const file = files.get(m.id);
    const withoutFile = !file?.link && historyContentType(m.type) !== null;
    if (withoutFile && job.filesMayWait) {
      waiting = true;
      continue;
    }
    const read = normalizeOpenWAWebhook({
      sessionId: channel.phoneNumberId,
      event: m.fromMe ? 'message.sent' : 'message.received',
      data: {
        ...m,
        ...(m.fromMe && hidden ? { to: `${hidden}@c.us` } : {}),
        media: file?.media,
        senderPhone: m.senderPhone ?? hidden,
      },
    });
    const linked = <T extends { media?: object | null }>(x: T): T =>
      file?.link && x.media
        ? { ...x, media: { ...x.media, link: file.link } }
        : x;
    const found = [
      ...read.messages.map((x) => oneToOne(job, 'openwa', linked(x))),
      ...read.ownSends.map((x) => ownSend(job, linked(x))),
      ...read.groupMessages.map((x) => inGroup(job, 'openwa', linked(x))),
    ];
    out.push(...found.map((x) => (withoutFile ? { ...x, withoutFile } : x)));
  }
  return { messages: oldestFirst(out), whole: whole && !waiting };
}
