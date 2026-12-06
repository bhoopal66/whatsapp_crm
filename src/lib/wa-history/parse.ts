/**
 * WhatsApp history import (migration 400): the sidecar's `chat.json` into
 * rows for `wa_history_messages_add`. Pure, no I/O.
 *
 * `chat.json` is `{ "<jid>": ChatStore.to_json() }` from
 * WhatsApp-Chat-Exporter 66e0161 (data_model.py): each chat's `messages`
 * is `{ "<id>": Message.to_json() }`, every attribute of the Message.
 * Lossless by rule: `raw` is the exporter's message object as parsed,
 * untouched; `body` is never truncated; a message we cannot classify is
 * `other`, never dropped. The exporter writes a text's newlines as
 * " <br>" (android_handler.py `_format_message_text`); `body` turns them
 * back into "\n" and `raw` keeps what the exporter wrote.
 *
 * No AI is called on this path, so `assertAiTransfer` does not apply.
 */

export const WA_HISTORY_KINDS = [
  'text',
  'image',
  'video',
  'audio',
  'voice',
  'document',
  'sticker',
  'location',
  'contact',
  'system',
  'deleted',
  'other',
] as const;
export type WaHistoryKind = (typeof WA_HISTORY_KINDS)[number];

/** One row for `wa_history_messages_add` (400); media_* filled on upload. */
export interface WaHistoryRow {
  wa_key_id: string;
  from_me: boolean;
  sent_at: string;
  sender: string | null;
  kind: WaHistoryKind;
  body: string | null;
  caption: string | null;
  media_path: string | null;
  media_mime: string | null;
  media_size: number | null;
  media_name: string | null;
  media_sha256: string | null;
  media_missing: boolean;
  /** The exporter's thumbnail (`thumb`), stored in wa-history-media. */
  thumb_path: string | null;
  reply_to_key_id: string | null;
  quoted_text: string | null;
  reactions: Record<string, unknown>;
  raw: Record<string, unknown>;
}

/** A row and the entries to read from the zip (`media/<path>`): the media
 *  file and the exporter's thumbnail (`thumb`), each null when absent. */
export interface ParsedMessage {
  row: WaHistoryRow;
  mediaEntry: string | null;
  thumbEntry: string | null;
}

export interface ParsedChat {
  jid: string;
  chatName: string | null;
  messages: ParsedMessage[];
}

export type WaHistoryParseCode =
  'bad_chat_json' | 'foreign_jid' | 'bad_message' | 'bad_calls_json';

export class WaHistoryParseError extends Error {
  constructor(readonly code: WaHistoryParseCode) {
    super(code);
    this.name = 'WaHistoryParseError';
  }
}

/** The exporter's text for a missing media file (android_handler.py). */
const MEDIA_MISSING = 'The media is missing';
const DELETED = 'Message deleted';

/**
 * Whether a jid is the 1:1 chat of this number: `<digits>@s.whatsapp.net`
 * (or the legacy `@c.us`), the digits equal to the customer's. Groups
 * (`@g.us`), broadcasts, LIDs and device suffixes never match.
 */
export function jidMatchesPhone(jid: string, phoneDigits: string): boolean {
  if (!/^\d{6,15}$/.test(phoneDigits)) return false;
  const m = /^(\d{6,15})@(s\.whatsapp\.net|c\.us)$/.exec(jid);
  return !!m && m[1] === phoneDigits;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

/** The exporter's timestamp (seconds; ms normalised) as ISO. */
function sentAt(ts: unknown): string | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const seconds = ts > 9_999_999_999 ? ts / 1000 : ts;
  const d = new Date(Math.round(seconds * 1000));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * A media `data` path as its zip entry: forward slashes, no leading `./`
 * or `/`, no `..` or empty segment (refused: null).
 */
export function mediaEntryFor(data: string): string | null {
  const parts = data
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) return null;
  return `media/${parts.join('/')}`;
}

const VCARD_MIME = 'text/x-vcard';
const VCARD_HREF = /href="([^"]+)"/;

/** The HTML entities markupsafe's `escape` writes, undone. */
function unescapeHtml(s: string): string {
  return s
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&#34;|&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * A contact card's zip entry, or null. Upstream (android_handler.py
 * `_process_vcard_row`) writes the .vcf and sets `data` to an HTML link to
 * it, with `meta: true` and `mime: "text/x-vcard"`; the sidecar bundles the
 * file as `media/vCards/...` (server.py `vcard_rel`: the first href,
 * unescaped and normalised, only under `vCards/` and ending `.vcf`). Same
 * rule here, so the entry is exactly the one the sidecar wrote.
 */
export function vcardEntryFor(data: string): string | null {
  const href = VCARD_HREF.exec(data);
  if (!href) return null;
  const entry = mediaEntryFor(unescapeHtml(href[1]!));
  if (!entry || !entry.startsWith('media/vCards/') || !entry.endsWith('.vcf'))
    return null;
  return entry;
}

/** The exporter's " <br>" newlines back into "\n" (text messages only). */
function unformat(text: string): string {
  return text.replace(/ <br>/g, '\n');
}

/**
 * The kind, from the fields the Android handler fills (`message_type` is
 * WhatsApp's media_wa_type: 0 text, 1 image, 2 audio, 3 video, 4 contact,
 * 5 location, 9 document, 13 gif, 15 deleted, 16 live location, 20
 * sticker). Unknown is `other`.
 */
export function kindOf(m: Record<string, unknown>): WaHistoryKind {
  const type = typeof m.message_type === 'number' ? m.message_type : null;
  const data = typeof m.data === 'string' ? m.data : null;
  const mime = typeof m.mime === 'string' ? m.mime.toLowerCase() : '';
  if (type === 15 || (m.meta === true && data === DELETED)) return 'deleted';
  if (
    type === 5 ||
    type === 16 ||
    (m.meta === true && !!data?.startsWith('Location shared:'))
  )
    return 'location';
  if (type === 4 || mime === 'text/x-vcard') return 'contact';
  if (m.sticker === true || type === 20) return 'sticker';
  if (m.media === true) {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/') || type === 13) return 'video';
    if (mime.startsWith('audio/'))
      return mime.includes('opus') || mime.includes('ogg') ? 'voice' : 'audio';
    if (type === 1) return 'image';
    if (type === 3) return 'video';
    if (type === 2) return 'audio';
    if (mime === 'media' || data === MEDIA_MISSING) return 'other';
    return 'document';
  }
  if (m.meta === true) return 'system';
  if ((type === 0 || type === null) && data !== null) return 'text';
  return 'other';
}

function parseMessage(id: string, value: unknown): ParsedMessage {
  if (!isObject(value)) throw new WaHistoryParseError('bad_message');
  const m = value;
  const at = sentAt(m.timestamp);
  // The sidecar (server.py `merge_lid_chats`) files a LID chat's message
  // whose id the merged chat already holds as "lid:<id>"; keep that prefix
  // on the WhatsApp key id too, or the two collide on the unique key.
  const lidPrefix = /^(?:lid:)+/.exec(id)?.[0] ?? '';
  const ownKey = str(m.key_id);
  const keyId = ownKey ? lidPrefix + ownKey : str(id);
  if (!at || !keyId) throw new WaHistoryParseError('bad_message');
  const kind = kindOf(m);
  const data = typeof m.data === 'string' ? m.data : null;
  // A contact card is media too: its .vcf is in the bundle.
  const isVcard = m.mime === VCARD_MIME;
  const isMedia = m.media === true || isVcard;
  const missing = isMedia && m.meta === true && data === MEDIA_MISSING;
  let mediaEntry: string | null = null;
  if (isVcard) mediaEntry = data ? vcardEntryFor(data) : null;
  else if (isMedia && !missing && m.meta !== true && data)
    mediaEntry = mediaEntryFor(data);
  let body: string | null = null;
  if (!isMedia && data !== null) body = kind === 'text' ? unformat(data) : data;
  const name = mediaEntry ? mediaEntry.split('/').pop()! : null;
  // The sidecar bundles `thumb` beside `data` (server.py), relative to the
  // same media root: the same normalisation.
  const thumb = str(m.thumb);
  const thumbEntry = thumb ? mediaEntryFor(thumb) : null;
  return {
    mediaEntry,
    thumbEntry,
    row: {
      wa_key_id: keyId,
      from_me: m.from_me === true,
      sent_at: at,
      sender: str(m.sender),
      kind,
      body,
      caption: typeof m.caption === 'string' ? m.caption : null,
      media_path: null,
      media_mime: isMedia && !missing ? str(m.mime) : null,
      media_size: null,
      media_name: name,
      media_sha256: null,
      media_missing: missing || (isMedia && !missing && !mediaEntry),
      thumb_path: null,
      reply_to_key_id: str(m.reply),
      quoted_text: typeof m.quoted_data === 'string' ? m.quoted_data : null,
      reactions: isObject(m.reactions) ? m.reactions : {},
      raw: m,
    },
  };
}

/**
 * Parses chat.json. Throws `WaHistoryParseError`: `bad_chat_json` for
 * a shape that is not the exporter's, `foreign_jid` when any jid is not
 * the customer's 1:1 jid (the sidecar already filters; this is defence
 * in depth), `bad_message` for a message without a time or key id.
 */
export function parseChatJson(text: string, phoneDigits: string): ParsedChat[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new WaHistoryParseError('bad_chat_json');
  }
  if (!isObject(doc)) throw new WaHistoryParseError('bad_chat_json');
  for (const jid of Object.keys(doc))
    if (!jidMatchesPhone(jid, phoneDigits))
      throw new WaHistoryParseError('foreign_jid');
  return Object.entries(doc).map(([jid, chat]) => {
    if (!isObject(chat) || !isObject(chat.messages))
      throw new WaHistoryParseError('bad_chat_json');
    return {
      jid,
      chatName: str(chat.name),
      messages: Object.entries(chat.messages).map(([id, msg]) =>
        parseMessage(id, msg)
      ),
    };
  });
}

/**
 * A neutral summary of a call record: kind and outcome only, never the
 * name or number. The exporter (android_handler.py
 * `_construct_call_description`) writes `data` as "A voice|video call
 * to|from <who> was <outcome>"; anything else is just "Call".
 */
export function callSummary(call: Record<string, unknown>): string {
  const data = typeof call.data === 'string' ? call.data : '';
  const m = /^A (voice|video) call (?:to|from) [\s\S]* was ([\s\S]+?)\.?$/.exec(
    data
  );
  if (!m) return 'Call';
  const what = m[1] === 'video' ? 'Video call' : 'Voice call';
  const rest = m[2];
  const lasted = /^initiated and lasted for (.+?) with /.exec(rest);
  const outcome = lasted
    ? `answered, ${lasted[1]}`
    : /^(cancelled|not answered|missed|unavailable)$/.test(rest)
      ? rest
      : 'unknown';
  return `${what} (${outcome})`;
}

/**
 * Parses calls.json: the sidecar's list of this customer's call records,
 * each the exporter's Message object for a call_log row. Each becomes a
 * `system` row: `raw` the record verbatim, `wa_key_id` `call:<key_id>`
 * (the call_id; the prefix keeps it apart from message key ids). Throws
 * `bad_calls_json` for a shape that is not a list of records with a key
 * and a time.
 */
export function parseCallsJson(text: string): WaHistoryRow[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new WaHistoryParseError('bad_calls_json');
  }
  if (!Array.isArray(doc)) throw new WaHistoryParseError('bad_calls_json');
  return doc.map((c: unknown): WaHistoryRow => {
    if (!isObject(c)) throw new WaHistoryParseError('bad_calls_json');
    const id =
      typeof c.key_id === 'number' && Number.isFinite(c.key_id)
        ? String(c.key_id)
        : str(c.key_id);
    const at = sentAt(c.timestamp);
    if (!id || !at) throw new WaHistoryParseError('bad_calls_json');
    return {
      wa_key_id: `call:${id}`,
      from_me: c.from_me === true,
      sent_at: at,
      sender: str(c.sender),
      kind: 'system',
      body: callSummary(c),
      caption: null,
      media_path: null,
      media_mime: null,
      media_size: null,
      media_name: null,
      media_sha256: null,
      media_missing: false,
      thumb_path: null,
      reply_to_key_id: null,
      quoted_text: null,
      reactions: {},
      raw: c,
    };
  });
}
