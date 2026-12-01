/**
 * Messages the owner of a personal OpenWA number (migration 190) types
 * on their phone, filed into their personal chat as sent by them.
 *
 * OpenWA reports every send of the number as `message.sent`, the CRM's
 * own sends included, with the id the REST send returned, which the
 * send path stores as `messages.message_id`. So a row already holding
 * that id is the CRM's send (or a replay) and nothing is written. When
 * the echo wins the race, the send path adopts the row instead
 * (send-message.ts, the 23505 branch).
 *
 * A photo, video, document, voice note or sticker sent from the phone is
 * fetched from the gateway's stored copy and mirrored into our bucket,
 * then filed as the inbound pipeline files an attachment; `send.text`
 * (a placeholder plus caption) is stored only when that fails.
 *
 * Archive only: no unread bump, no reopen, no fan-out, no push, no
 * outbound webhook. Runs on the service role (the webhook has no user).
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import { parseOwnObjectUrl } from '@/lib/media/own-object';

import type { WhatsAppChannel } from './channels';
import {
  findOrCreateContact,
  findOrCreatePersonalChat,
  resolveInboundMediaUrl,
} from './inbound-pipeline';
import { InboundPersistError } from './inbound-persist-error';
import { getContactPhone } from './openwa-api';
import type { NormalizedOpenWAOwnSend } from './openwa-webhook';

export interface OwnSend extends Pick<
  NormalizedOpenWAOwnSend,
  'kind' | 'caption' | 'media' | 'location'
> {
  id: string;
  peerPhone: string;
  /** Stored as a text row when there is no file to store. */
  text: string;
  /** Epoch seconds, as a string. */
  timestamp: string;
}

export type OwnSendOutcome = 'inserted' | 'exists' | 'skipped';

function isoFromSeconds(seconds: string): string {
  const n = Number(seconds);
  return Number.isFinite(n) && n > 0
    ? new Date(n * 1000).toISOString()
    : new Date().toISOString();
}

const FILE_KINDS = new Set(['image', 'video', 'document', 'audio', 'sticker']);

/**
 * The row's content, as `parseMessageContent` and `processMessage` in
 * inbound-pipeline.ts store an inbound message, plus the chat preview
 * (`contentText || [type]`, as the inbound bump writes it). Never throws:
 * the mirror swallows its own failures.
 */
async function ownSendContent(
  send: OwnSend,
  channel: WhatsAppChannel
): Promise<{ row: Record<string, unknown>; preview: string }> {
  const placeholder = {
    row: { content_type: 'text', content_text: send.text },
    preview: send.text,
  };
  const kind = send.kind;
  if (kind && FILE_KINDS.has(kind) && send.media) {
    // Mirrors even when the account opted out: an OpenWA link is the
    // gateway's loopback URL, which no browser can load.
    const url = await resolveInboundMediaUrl(
      { id: send.id, media: send.media, timestamp: send.timestamp },
      channel,
      { accountId: channel.accountId }
    );
    if (!url) return placeholder;
    const text =
      send.caption ?? (kind === 'document' ? send.media.filename : null);
    return {
      row: {
        // Stickers are WebP images, as inbound stores them.
        content_type: kind === 'sticker' ? 'image' : kind,
        content_text: text,
        media_url: url,
        media_type: send.media.mimeType,
      },
      preview: text || `[${kind}]`,
    };
  }
  if (kind === 'location' && send.location) {
    const loc = send.location;
    const text = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
      .filter(Boolean)
      .join(' - ');
    return {
      row: { content_type: 'location', content_text: text },
      preview: text,
    };
  }
  if (kind === 'contacts') {
    return {
      row: { content_type: 'contacts', content_text: send.text },
      preview: send.text,
    };
  }
  return placeholder;
}

export async function persistOwnSend(
  db: SupabaseClient,
  channel: WhatsAppChannel,
  send: OwnSend,
  // 'throw': a contact or chat that could not be resolved throws
  // `InboundPersistError` instead of being skipped.
  opts: { onPersistFailure?: 'throw' } = {}
): Promise<OwnSendOutcome> {
  const ownerId = channel.isPersonal ? channel.personalUserId : null;
  if (!ownerId) return 'skipped';

  // The same send may already be filed under another contact row when
  // the stored phone differs from the gateway's digits, so the id is
  // looked up across this number first, in any conversation.
  const { data: onNumber, error: numberReadError } = await db
    .from('messages')
    .select('id')
    .eq('channel_id', channel.id)
    .eq('message_id', send.id)
    .limit(1);
  if (numberReadError) throw numberReadError;
  if (onNumber && onNumber.length > 0) return 'exists';

  const contact = await findOrCreateContact(
    channel.accountId,
    ownerId,
    send.peerPhone,
    send.peerPhone,
    // The phone number is only a placeholder name for a new contact; it
    // must never rename a contact the company already has.
    { rename: false }
  );
  if (!contact) {
    if (opts.onPersistFailure === 'throw')
      throw new InboundPersistError('contact');
    return 'skipped';
  }
  const chat = await findOrCreatePersonalChat(
    db,
    channel.accountId,
    contact.contact.id,
    channel
  );
  if (!chat) {
    if (opts.onPersistFailure === 'throw')
      throw new InboundPersistError('conversation');
    return 'skipped';
  }
  const conversationId = chat.conversation.id as string;

  const { data: existing, error: readError } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('message_id', send.id)
    .limit(1);
  if (readError) throw readError;
  if (existing && existing.length > 0) return 'exists';

  // Only after both checks above, so a CRM send's echo or a redelivery
  // never fetches the file again.
  const content = await ownSendContent(send, channel);
  const fileUrl =
    typeof content.row.media_url === 'string' ? content.row.media_url : null;
  if (fileUrl) {
    // The CRM files its own send only once the gateway has answered, so
    // its echo can pass both checks above while that row is still on its
    // way: look again now the file is here.
    const { data: filed, error: refetchError } = await db
      .from('messages')
      .select('id, media_url')
      .eq('channel_id', channel.id)
      .eq('message_id', send.id)
      .limit(1);
    if (refetchError) throw refetchError;
    if (filed && filed.length > 0) {
      const sharedBy = (filed as { media_url?: string | null }[]).some(
        (r) => r.media_url === fileUrl
      );
      // A redelivery of this same send may have filed the same object.
      if (!sharedBy) await removeMirroredFile(db, channel, filed, fileUrl);
      return 'exists';
    }
  }
  const createdAt = isoFromSeconds(send.timestamp);
  const { data: inserted, error } = await db
    .from('messages')
    .upsert(
      {
        conversation_id: conversationId,
        sender_type: 'agent',
        sender_id: ownerId,
        ...content.row,
        message_id: send.id,
        status: 'sent',
        provider: 'openwa',
        channel_id: channel.id,
        created_at: createdAt,
      },
      { onConflict: 'conversation_id,message_id', ignoreDuplicates: true }
    )
    .select('id');
  if (error) throw error;
  if (!inserted || inserted.length === 0) return 'exists';

  const { error: summaryError } = await db
    .from('conversations')
    .update({
      last_message_text: content.preview,
      last_message_at: createdAt,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversationId)
    // Forward-only: a late or replayed send must not rewind the preview.
    .or(`last_message_at.is.null,last_message_at.lt.${createdAt}`);
  if (summaryError) {
    console.error('[own-send] summary update failed:', summaryError);
  }
  return 'inserted';
}

/**
 * Best-effort removal of a file mirrored for a send that turned out to be
 * filed already. Only our own chat-media object in this account's folder;
 * never throws. Logs carry row ids only.
 */
async function removeMirroredFile(
  db: SupabaseClient,
  channel: WhatsAppChannel,
  filed: { id?: string }[],
  url: string
): Promise<void> {
  const ref = parseOwnObjectUrl(url);
  const rowId = filed[0]?.id ?? null;
  if (ref?.bucket !== 'chat-media' || ref.accountId !== channel.accountId) {
    return;
  }
  try {
    const { error } = await db.storage.from('chat-media').remove([ref.path]);
    if (error) {
      console.warn('[own-send] could not remove an echo file for', rowId);
    }
  } catch {
    console.warn('[own-send] could not remove an echo file for', rowId);
  }
}

/**
 * The phone number behind an `@lid` peer, or null when the gateway has
 * not learned it. Best-effort: any failure is null.
 */
export async function resolveOpenWALidPhone(args: {
  apiKey: string;
  sessionId: string;
  lid: string;
}): Promise<string | null> {
  try {
    return await getContactPhone({
      apiKey: args.apiKey,
      sessionId: args.sessionId,
      contactId: args.lid,
      timeoutMs: 10_000,
    });
  } catch {
    return null;
  }
}
