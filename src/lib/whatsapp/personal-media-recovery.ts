/**
 * Puts the real files back into a personal chat (migration 191) where
 * only a text placeholder was stored: the one-time history import keeps
 * media as "[photo]\n<caption>" and the like, and a phone-sent own send
 * arrives as "[photo] <caption>" (`OWN_SEND_PLACEHOLDER`). Both are
 * text rows with no `media_url`.
 *
 * Two sources, in this order:
 *  1. The chat's newest 100 messages read with `includeMedia`, which
 *     inlines the bytes (base64) until the call has carried 25 MiB;
 *     past that a file comes back `omitted`.
 *  2. The gateway's own stored copy, for placeholder rows the first
 *     read did not deliver. The gateway keeps one only for messages it
 *     saw live, so only rows created at or after `liveSince` are tried,
 *     newest first, at most `FALLBACK_LIMIT` per call.
 *
 * Files are stored through `mirrorInboundMedia` under the same media id
 * live inbound uses (`toOpenWAMediaId`), so names, the bucket's size cap
 * and MIME rules are the live ones. The row is then rewritten with the
 * service-role client (284's `messages_session_no_change` refuses only
 * signed-in sessions), compare-and-set on the text that was read, so a
 * row changed meanwhile is left alone.
 *
 * Message ids spell out phone numbers: logs carry our row ids only.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { supabaseAdmin } from '@/lib/flows/admin-client';
import { BodyTooLargeError } from '@/lib/media/capped-body';
import { boundStoredText } from '@/lib/text/linear';

import type { WhatsAppChannel } from './channels';
import { mirrorInboundMedia, type MirrorStorage } from './mirror-inbound-media';
import {
  OpenWAError,
  downloadMedia,
  getChatHistory,
  getMediaUrl,
  toOpenWAMediaId,
  type OpenWAHistoryMedia,
  type OpenWAHistoryMessage,
} from './openwa-api';

// ============================================================
// Placeholders (pure)
// ============================================================

/** What a recovered row's `content_type` becomes. */
export type RecoveredContentType = 'image' | 'video' | 'document' | 'audio';

/**
 * Every placeholder label, and the `content_type` its file takes. A
 * voice note is audio and a sticker an image: `messages_content_type_check`
 * (050) has neither, and live inbound maps them the same way.
 */
export const PLACEHOLDER_CONTENT_TYPES: Readonly<
  Record<string, RecoveredContentType>
> = {
  '[photo]': 'image',
  '[video]': 'video',
  '[document]': 'document',
  '[audio]': 'audio',
  '[voice note]': 'audio',
  '[sticker]': 'image',
};

/**
 * The same rule as `parsePlaceholder`, for PostgREST's `match` (`~`): a
 * label at the very start, then the end, a newline (the import) or a
 * space (a phone-sent own send). Valid as a JS RegExp too.
 */
export const PLACEHOLDER_PATTERN =
  '^\\[(photo|video|document|audio|voice note|sticker)\\](\\n| |$)';

export interface ParsedPlaceholder {
  label: string;
  contentType: RecoveredContentType;
  /** The text after the label, trimmed; null when there is none. */
  caption: string | null;
}

/** A stored placeholder's label, kind and caption, or null for any other text. */
export function parsePlaceholder(
  text: string | null | undefined
): ParsedPlaceholder | null {
  if (typeof text !== 'string') return null;
  for (const [label, contentType] of Object.entries(
    PLACEHOLDER_CONTENT_TYPES
  )) {
    if (!text.startsWith(label)) continue;
    const rest = text.slice(label.length);
    if (rest !== '' && rest[0] !== '\n' && rest[0] !== ' ') return null;
    return { label, contentType, caption: rest.trim() || null };
  }
  return null;
}

/** A history message's `type` → the `content_type` its file takes, or null. */
export function historyContentType(
  type: string | null | undefined
): RecoveredContentType | null {
  switch (type) {
    case 'image':
    case 'sticker':
      return 'image';
    case 'video':
      return 'video';
    case 'document':
      return 'document';
    case 'audio':
    case 'voice':
      return 'audio';
    default:
      return null;
  }
}

/**
 * The recovered row's `content_text`: the gateway's caption, else the
 * one after the placeholder label; a document with neither shows its
 * file name, as live inbound does. Audio and stickers carry none.
 */
export function recoveredCaption(args: {
  contentType: RecoveredContentType;
  label: string;
  gatewayBody?: string | null;
  placeholderCaption: string | null;
  fileName?: string | null;
}): string | null {
  if (args.contentType === 'audio' || args.label === '[sticker]') return null;
  const caption =
    (args.gatewayBody ?? '').trim() ||
    args.placeholderCaption ||
    (args.contentType === 'document' ? (args.fileName ?? '').trim() : '');
  return boundStoredText(caption) || null;
}

// ============================================================
// Errors
// ============================================================

/** Reading the placeholder rows failed. Retryable. */
export class MediaRecoveryReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaRecoveryReadError';
  }
}

/**
 * Whether a `recoverChatMedia` throw is worth another try later. The
 * history read's `OpenWAError` passes through unchanged: 5xx (our own
 * 503 for a network failure or timeout among them) and 429 are
 * retryable; any other 4xx (key refused, session missing, number not
 * linked) is not, until the number is fixed. A failed database read is
 * retryable. Anything else is a bug: not retryable.
 */
export function isRetryableRecoveryError(err: unknown): boolean {
  if (err instanceof MediaRecoveryReadError) return true;
  return (
    err instanceof OpenWAError && (err.status >= 500 || err.status === 429)
  );
}

// ============================================================
// Recovery
// ============================================================

/** The history read's size; the gateway inlines media for at most 100. */
export const HISTORY_LIMIT = 100;
/** Stored-copy downloads per call, newest rows first. */
export const FALLBACK_LIMIT = 50;
/** Message ids per `in` filter, to keep the request URL short. */
const ID_CHUNK = 25;

interface PlaceholderRow {
  id: string;
  message_id: string;
  content_text: string;
  created_at: string;
}

const ROW_COLUMNS = 'id, message_id, content_text, created_at';

export interface RecoverChatMediaArgs {
  /** Service role. */
  admin: SupabaseClient;
  /** The personal OpenWA number, decrypted. */
  channel: WhatsAppChannel;
  /** '<digits>@c.us' or '<digits>@lid'. */
  chatId: string;
  /** The personal chat the rows live in. */
  conversationId: string;
  /** From when the gateway saw this number's traffic live (ISO); null: never. */
  liveSince: string | null;
  /** For the history read. */
  timeoutMs: number;
  /** Defaults to the service-role client's storage. */
  storage?: MirrorStorage;
}

export interface RecoverChatMediaResult {
  /** Placeholder rows in the chat before this call. */
  placeholders: number;
  /** Rows that now carry their file. */
  recovered: number;
  /**
   * Rows whose file this call tried, or knew of, and could not store:
   * omitted from the history read and older than `liveSince`, or a
   * failed download or upload. Rows neither read nor tried (outside the
   * newest 100 and older than `liveSince`), and rows changed meanwhile,
   * count in neither.
   */
  unavailable: number;
}

/**
 * Replace one personal chat's media placeholders with the real files.
 * Throws only when the rows cannot be read or the history read fails
 * (`isRetryableRecoveryError` classifies it); a single file's failure
 * counts as unavailable.
 */
export async function recoverChatMedia(
  args: RecoverChatMediaArgs
): Promise<RecoverChatMediaResult> {
  const { admin, channel, chatId, conversationId, liveSince } = args;
  const storage = args.storage ?? supabaseAdmin().storage;

  // The rows of THIS chat on THIS number: the channel filter keeps a
  // mismatched conversation from filing one account's files in another.
  const placeholderRows = () =>
    admin
      .from('messages')
      .select(ROW_COLUMNS)
      .eq('conversation_id', conversationId)
      .eq('channel_id', channel.id)
      .eq('content_type', 'text')
      .is('media_url', null)
      .filter('content_text', 'match', PLACEHOLDER_PATTERN);

  const { count, error: countError } = await admin
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('channel_id', channel.id)
    .eq('content_type', 'text')
    .is('media_url', null)
    .filter('content_text', 'match', PLACEHOLDER_PATTERN);
  if (countError) {
    throw new MediaRecoveryReadError(
      `Could not count media placeholders: ${countError.message}`
    );
  }
  const result: RecoverChatMediaResult = {
    placeholders: count ?? 0,
    recovered: 0,
    unavailable: 0,
  };
  if (result.placeholders === 0) return result;

  const history = await getChatHistory({
    apiKey: channel.accessToken,
    sessionId: channel.phoneNumberId,
    chatId,
    limit: HISTORY_LIMIT,
    includeMedia: true,
    timeoutMs: args.timeoutMs,
  });

  const failed = new Set<string>();
  const fill = async (
    row: PlaceholderRow,
    store: () => Promise<{
      url: string | null;
      mimeType: string | null;
      contentType: RecoveredContentType;
      caption: string | null;
    }>
  ) => {
    const outcome = await store();
    if (!outcome.url) {
      failed.add(row.id);
      return;
    }
    const { data, error } = await admin
      .from('messages')
      .update({
        content_type: outcome.contentType,
        media_url: outcome.url,
        media_type: outcome.mimeType,
        content_text: outcome.caption,
      })
      .eq('id', row.id)
      .eq('content_text', row.content_text)
      .is('media_url', null)
      .select('id');
    if (error) {
      console.warn(
        `[media-recovery] could not update message ${row.id}:`,
        error.message
      );
      failed.add(row.id);
      return;
    }
    failed.delete(row.id);
    // No row back: it changed since it was read, and stays as it is.
    if ((data ?? []).length > 0) result.recovered += 1;
  };

  // ---- 1. The history read's inline files ----
  const byId = new Map<string, OpenWAHistoryMessage>();
  for (const msg of history) {
    if (historyContentType(msg.type) && msg.media) byId.set(msg.id, msg);
  }
  const ids = [...byId.keys()];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const { data, error } = await placeholderRows().in(
      'message_id',
      ids.slice(i, i + ID_CHUNK)
    );
    if (error) {
      throw new MediaRecoveryReadError(
        `Could not read media placeholders: ${error.message}`
      );
    }
    for (const row of (data ?? []) as PlaceholderRow[]) {
      const parsed = parsePlaceholder(row.content_text);
      const msg = byId.get(row.message_id);
      if (!parsed || !msg?.media) continue;
      const media = msg.media;
      if (!media.data) {
        // Omitted: the stored copy below may still have it.
        failed.add(row.id);
        continue;
      }
      const contentType = historyContentType(msg.type) ?? parsed.contentType;
      await fill(row, async () => ({
        url: await mirrorInboundMedia({
          storage,
          accountId: channel.accountId,
          mediaId: toOpenWAMediaId(chatId, row.message_id),
          downloadUrl: 'openwa-history:inline',
          accessToken: channel.accessToken,
          download: async ({ maxBytes }) => decodeInline(media, maxBytes),
          mimeType: media.mimetype,
          fileSize: media.sizeBytes ?? null,
          fileName: media.filename ?? null,
          messageTimestamp: msg.timestamp ?? epochSeconds(row.created_at),
        }),
        mimeType: media.mimetype?.trim() || null,
        contentType,
        caption: recoveredCaption({
          contentType,
          label: parsed.label,
          gatewayBody: msg.body,
          placeholderCaption: parsed.caption,
          fileName: media.filename,
        }),
      }));
    }
  }

  // ---- 2. The gateway's stored copy, for messages it saw live ----
  if (liveSince) {
    const { data, error } = await placeholderRows()
      .gte('created_at', liveSince)
      .order('created_at', { ascending: false })
      .limit(FALLBACK_LIMIT);
    if (error) {
      throw new MediaRecoveryReadError(
        `Could not read media placeholders: ${error.message}`
      );
    }
    for (const row of (data ?? []) as PlaceholderRow[]) {
      const parsed = parsePlaceholder(row.content_text);
      if (!parsed) continue;
      const mediaId = toOpenWAMediaId(chatId, row.message_id);
      // The response's type: getMediaUrl's is a stand-in, and a MIME
      // handed to the mirror would win over the real one.
      let servedType: string | null = null;
      await fill(row, async () => ({
        url: await mirrorInboundMedia({
          storage,
          accountId: channel.accountId,
          mediaId,
          downloadUrl: getMediaUrl({
            sessionId: channel.phoneNumberId,
            mediaId,
          }).url,
          accessToken: channel.accessToken,
          download: async ({ downloadUrl, maxBytes }) => {
            const got = await downloadMedia({
              apiKey: channel.accessToken,
              sessionId: channel.phoneNumberId,
              downloadUrl,
              maxBytes,
            });
            servedType = got.contentType;
            return got;
          },
          mimeType: null,
          fileSize: null,
          fileName: null,
          messageTimestamp: epochSeconds(row.created_at),
        }),
        mimeType: servedType,
        contentType: parsed.contentType,
        caption: recoveredCaption({
          contentType: parsed.contentType,
          label: parsed.label,
          placeholderCaption: parsed.caption,
        }),
      }));
    }
  }

  result.unavailable = failed.size;
  return result;
}

/** History base64 → bytes, refusing past `maxBytes` before decoding. */
function decodeInline(
  media: OpenWAHistoryMedia,
  maxBytes: number
): { buffer: Buffer; contentType: string } {
  const data = media.data ?? '';
  const estimate = Math.floor((data.length * 3) / 4);
  if (estimate > maxBytes + 2) throw new BodyTooLargeError(estimate, maxBytes);
  const buffer = Buffer.from(data, 'base64');
  if (buffer.byteLength > maxBytes) {
    throw new BodyTooLargeError(buffer.byteLength, maxBytes);
  }
  return {
    buffer,
    contentType: media.mimetype || 'application/octet-stream',
  };
}

function epochSeconds(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
