/**
 * One automated message to a customer in their company chat, on the chat's
 * OWN number (its pin, else the number it is on; a chat with no number yet
 * follows the human inbox rule), never a personal chat or number, nor the
 * number for automatic messages to staff (443). Used by the case CSAT
 * (246) and the reminders for approved cases that are not funded (451).
 *
 *  * Whapi / OpenWA: the text.
 *  * Meta inside the customer's 24-hour window on that number: the same
 *    text. Outside it: the template, when the caller's check allows it;
 *    without one the message is HELD ('awaiting_template').
 *
 * Recorded as a bot message. A chat or contact that cannot be read is HELD
 * ('lookup_failed') too. A contact opted out since the claim is refused
 * ('opted_out'). On a linked device the number's daily limit of new chats
 * applies (migration 204, as for broadcasts): over it the message is HELD
 * ('number_daily_limit'). Team activity's other send checks are not run. A
 * chat whose number is logged out is HELD too ('number_disconnected'): the
 * message waits for that number and never moves to another one
 * (whatsapp/stand-in.ts).
 *
 * The caller's hand-off is the last thing before the gateway. After it,
 * only a definite refusal is a CompanyChatRefusal: a timeout, a 5xx or a
 * lost connection may have delivered the message, so it is 'unconfirmed',
 * with its row in the chat (no provider id, shown as still sending) so
 * that a reply to it counts.
 *
 * Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { decideCsatSend } from '@/lib/cases/csat';
import { serviceWindowOpen } from '@/lib/compass/meta-template';
import { checkAutoStartAllowed } from '@/lib/team-activity/auto-guard';
import {
  ChannelError,
  loadChannels,
  resolveSendChannel,
  type WhatsAppChannel,
} from '@/lib/whatsapp/channels';
import {
  checkSend,
  refundSendReservation,
  type SendReservation,
} from '@/lib/whatsapp/meta-health/check-send';
import {
  isRecipientNotAllowedError,
  isValidE164,
  phoneVariants,
  sanitizePhoneForMeta,
} from '@/lib/whatsapp/phone-utils';
import {
  isDefiniteSendRefusal,
  sendTemplate,
  sendText,
} from '@/lib/whatsapp/provider';
import { isNumberDown } from '@/lib/whatsapp/stand-in';
import {
  renderTemplateBody,
  resolveTemplateRow,
} from '@/lib/whatsapp/template-body';

/** A send refused: certainly nothing went out. A code safe to store. */
export class CompanyChatRefusal extends Error {
  override readonly name = 'CompanyChatRefusal';
  constructor(readonly code: string) {
    super(`company chat message refused: ${code}`);
  }
}

export type CompanyChatHeld = { outcome: 'held'; reason: string };

export type CompanyChatSendResult =
  | {
      outcome: 'sent';
      via: 'template' | 'text';
      providerMessageId: string | null;
      messageId: string | null;
    }
  /** Nothing was sent; it may go out later. */
  | CompanyChatHeld
  /** The gateway may have it (a timeout, a 5xx): never resent. */
  | {
      outcome: 'unconfirmed';
      via: 'template' | 'text';
      messageId: string | null;
      reason: string;
    }
  /** The claim was lost before the gateway: nothing sent, nothing to mark. */
  | { outcome: 'lost' };

type TemplateRow = NonNullable<
  Awaited<ReturnType<typeof resolveTemplateRow>>['row']
>;

export interface CompanyChatMessage {
  accountId: string;
  conversationId: string;
  contactId: string;
  text: string;
  /** For a Meta number outside the customer's 24-hour window. */
  template: {
    /** Null: none is chosen. */
    name: string | null;
    language: string | null;
    /** {{1}} and {{2}}. */
    params: [string, string];
    usable: (row: TemplateRow) => boolean;
  };
  /** The last thing before the gateway. Null: go ahead. */
  handOff: () => Promise<CompanyChatHeld | { outcome: 'lost' } | null>;
  /** Starts this message's log lines: "[cases] csat". */
  logAs: string;
}

/** Why an automated message to a customer may not use this number at all. */
export function customerNumberRefusal(
  channel: Pick<WhatsAppChannel, 'isPersonal' | 'automationOnly'>
): 'personal_number' | 'automation_number' | null {
  if (channel.isPersonal) return 'personal_number';
  return channel.automationOnly ? 'automation_number' : null;
}

async function chatChannel(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  own: string | null
): Promise<WhatsAppChannel> {
  if (own) {
    const channel = (await loadChannels(db, accountId)).find(
      (c) => c.id === own
    );
    if (!channel) throw new CompanyChatRefusal('not_connected');
    return channel;
  }
  return resolveSendChannel(
    db,
    accountId,
    'inbox',
    conversationId,
    null,
    null,
    {
      channelId: null,
      sendChannelId: null,
      personalOwnerId: null,
    }
  );
}

/** The customer wrote to this Meta number less than 24 hours ago. */
async function metaWindowOpen(
  db: SupabaseClient,
  conversationId: string,
  channelId: string
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('created_at')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .eq('channel_id', channelId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return false;
  return serviceWindowOpen((data as { created_at?: string }).created_at);
}

/** Nothing was sent: held. */
function lookupFailed(
  logAs: string,
  table: string,
  code: string | undefined
): CompanyChatHeld {
  console.error(`${logAs} ${table} read failed`, code ?? '');
  return { outcome: 'held', reason: 'lookup_failed' };
}

/** The message in the chat, and the chat's preview. Never throws. */
async function recordMessage(
  db: SupabaseClient,
  message: CompanyChatMessage,
  channel: WhatsAppChannel,
  sent: {
    via: 'template' | 'text';
    body: string;
    waMessageId: string | null;
    status: 'sent' | 'sending';
  }
): Promise<string | null> {
  try {
    const { data: msg, error: msgError } = await db
      .from('messages')
      .insert({
        conversation_id: message.conversationId,
        sender_type: 'bot',
        content_type: sent.via,
        content_text: sent.body,
        template_name: sent.via === 'template' ? message.template.name : null,
        message_id: sent.waMessageId,
        status: sent.status,
        provider: channel.provider,
        channel_id: channel.id,
      })
      .select('id')
      .single();
    if (msgError)
      console.error(`${message.logAs} message not saved`, msgError.code ?? '');
    const messageId = msg ? String(msg.id) : null;
    const now = new Date().toISOString();
    try {
      await db
        .from('conversations')
        .update({
          last_message_text: sent.body,
          last_message_at: now,
          updated_at: now,
        })
        .eq('id', message.conversationId)
        .eq('account_id', message.accountId);
    } catch {
      // The preview only.
    }
    return messageId;
  } catch {
    return null;
  }
}

export async function sendCompanyChatMessage(
  db: SupabaseClient,
  message: CompanyChatMessage
): Promise<CompanyChatSendResult> {
  const { text, template, logAs } = message;
  const { data: conv, error: convError } = await db
    .from('conversations')
    .select('id, contact_id, channel_id, send_channel_id, personal_owner_id')
    .eq('id', message.conversationId)
    .eq('account_id', message.accountId)
    .maybeSingle();
  if (convError) return lookupFailed(logAs, 'conversations', convError.code);
  if (!conv || conv.contact_id !== message.contactId)
    throw new CompanyChatRefusal('conversation_missing');
  if (conv.personal_owner_id) throw new CompanyChatRefusal('personal_number');

  const { data: contact, error: contactError } = await db
    .from('contacts')
    .select('id, phone, opted_out_at, do_not_contact_at')
    .eq('id', message.contactId)
    .eq('account_id', message.accountId)
    .maybeSingle();
  if (contactError) return lookupFailed(logAs, 'contacts', contactError.code);
  // The claim checked this once for its whole batch; a STOP may have
  // arrived since.
  if (contact?.opted_out_at || contact?.do_not_contact_at)
    throw new CompanyChatRefusal('opted_out');
  const sanitized = contact?.phone ? sanitizePhoneForMeta(contact.phone) : '';
  if (!isValidE164(sanitized)) throw new CompanyChatRefusal('invalid_number');

  let channel: WhatsAppChannel;
  try {
    channel = await chatChannel(
      db,
      message.accountId,
      message.conversationId,
      (conv.send_channel_id as string | null) ??
        (conv.channel_id as string | null) ??
        null
    );
  } catch (err) {
    if (!(err instanceof ChannelError)) throw err;
    if (err.code === 'channel_lookup_failed')
      return lookupFailed(logAs, 'channels', err.code);
    throw new CompanyChatRefusal(err.code);
  }
  const refusal = customerNumberRefusal(channel);
  if (refusal) throw new CompanyChatRefusal(refusal);
  if (isNumberDown(channel))
    return { outcome: 'held', reason: 'number_disconnected' };

  let decision: 'text' | 'template' | 'hold';
  let templateRow: TemplateRow | null = null;
  const provider = channel.provider;
  switch (provider) {
    case 'meta': {
      const windowOpen = await metaWindowOpen(
        db,
        message.conversationId,
        channel.id
      );
      if (!windowOpen && template.name) {
        templateRow = (
          await resolveTemplateRow(
            db,
            message.accountId,
            template.name,
            template.language
          )
        ).row;
      }
      decision = decideCsatSend({
        provider,
        windowOpen,
        templateApproved: !!templateRow && template.usable(templateRow),
      });
      break;
    }
    case 'whapi':
    case 'openwa':
      decision = decideCsatSend({
        provider,
        windowOpen: false,
        templateApproved: false,
      });
      break;
    default: {
      const never: never = provider;
      throw new Error(`unsupported provider ${String(never)}`);
    }
  }
  if (decision === 'hold')
    return { outcome: 'held', reason: 'awaiting_template' };

  const row = templateRow;
  const body =
    decision === 'template' && row
      ? renderTemplateBody(row.body_text, template.params)
      : text;
  const attempt = async (to: string): Promise<string> =>
    decision === 'template' && row
      ? (
          await sendTemplate({
            channel,
            to,
            template: row,
            bodyParams: template.params,
          })
        ).messageId
      : (await sendText({ channel, to, text })).messageId;

  // The number's own daily limit of new chats (204): a no-op on Meta,
  // fails open.
  const check = await checkAutoStartAllowed(
    db,
    message.accountId,
    message.conversationId,
    channel
  );
  if (check.blocked) return { outcome: 'held', reason: 'number_daily_limit' };

  // The send guard (meta-health/check-send.ts) before the template, as in
  // automations/channel-send.ts; a text send is not guarded. While the
  // owner's `enforce` is off it always allows (the decision is only
  // logged). A refusal sends nothing: opt-out and a blocked number are
  // final (refused), any other reason (a pause, unreadable state) is held.
  let reservation: SendReservation | undefined;
  if (decision === 'template' && row) {
    const verdict = await checkSend(db, {
      accountId: message.accountId,
      configId: channel.id,
      contactId: message.contactId,
      // Only an approved utility template gets here (template.usable).
      kind: 'UTILITY',
      templateName: template.name ?? '',
    });
    if (!verdict.allow) {
      const reason = verdict.reason.toLowerCase();
      if (verdict.reason === 'OPTED_OUT' || verdict.reason === 'TOTAL_BLOCK')
        throw new CompanyChatRefusal(reason);
      return { outcome: 'held', reason };
    }
    reservation = verdict.reservation;
  }

  const stop = await message.handOff();
  if (stop) return stop;

  const via = decision === 'template' ? 'template' : 'text';
  let waMessageId = '';
  let refused = false;
  for (const v of phoneVariants(sanitized)) {
    try {
      waMessageId = await attempt(v);
      refused = false;
      break;
    } catch (err) {
      if (!isDefiniteSendRefusal(err)) {
        // It may have been delivered: no other variant, never resent.
        const reason = err instanceof Error ? err.name.toLowerCase() : 'error';
        const messageId = await recordMessage(db, message, channel, {
          via,
          body,
          waMessageId: null,
          status: 'sending',
        });
        return { outcome: 'unconfirmed', via, messageId, reason };
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (!isRecipientNotAllowedError(msg)) {
        // Certainly not sent: any held spend goes back.
        await refundSendReservation(db, reservation);
        throw new CompanyChatRefusal(
          err instanceof Error ? err.name.toLowerCase() : 'error'
        );
      }
      refused = true;
    }
  }
  if (refused) {
    await refundSendReservation(db, reservation);
    throw new CompanyChatRefusal('invalid_number');
  }

  // The gateway has the message: nothing below may turn it into a failure.
  return {
    outcome: 'sent',
    via,
    providerMessageId: waMessageId,
    messageId: await recordMessage(db, message, channel, {
      via,
      body,
      waMessageId,
      status: 'sent',
    }),
  };
}
