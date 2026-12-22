import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import {
  sendMessageToConversation,
  SendMessageError,
  RestrictedSendError,
} from '@/lib/whatsapp/send-message';
import {
  loadChannels,
  pickByProvider,
  primaryChannel,
  isWhatsAppProvider,
  ChannelError,
} from '@/lib/whatsapp/channels';
import {
  planForward,
  MAX_FORWARD_TARGETS,
  type ForwardTargetResult,
} from '@/lib/whatsapp/forward';
import { resolveForwardMediaUrl } from '@/lib/whatsapp/forward-media';

// Re-hosting an attachment is a download + upload before the first
// send; give it the same headroom as the webhook routes.
export const maxDuration = 60;

/** When no further chat is started: five sends can each wait 30 s. */
const FORWARD_BUDGET_MS = 25_000;

const REASON_TEXT = {
  unsupported_type: 'This kind of message cannot be forwarded',
  empty: 'This message has no content to forward',
  no_media: 'The attachment on this message is unavailable',
} as const;

/** A read that failed is not "not found": nothing was sent, try again. */
function unreadable(what: string, error: { message: string; code: string }) {
  console.error(`[forward] could not read the ${what}:`, {
    message: error.message,
    code: error.code,
  });
  return NextResponse.json(
    { error: 'The service is temporarily unavailable. Please try again.' },
    { status: 503 }
  );
}

/**
 * Forward one message into up to `MAX_FORWARD_TARGETS` other chats.
 *
 * Each target is an ordinary agent send through the shared send core,
 * so everything a composer send does still applies per target: the
 * reply follows that customer's number, phone-variant retry, flow
 * pausing, and Meta's 24-hour window — which is the failure to expect,
 * since forwarding to a contact who has not written recently is exactly
 * a business-initiated free-form message.
 *
 * Targets succeed or fail independently; the response lists each, so a
 * closed window on one contact doesn't hide that the other four went.
 */
export async function POST(request: Request) {
  try {
    // Same gate as /api/whatsapp/send — see the comment there for why
    // RLS alone is too late.
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    const messageId = body?.message_id;
    const rawTargets = body?.conversation_ids;

    if (typeof messageId !== 'string' || !messageId) {
      return NextResponse.json(
        { error: 'message_id is required' },
        { status: 400 }
      );
    }
    if (
      !Array.isArray(rawTargets) ||
      rawTargets.length === 0 ||
      !rawTargets.every((id) => typeof id === 'string' && id)
    ) {
      return NextResponse.json(
        { error: 'conversation_ids must be a non-empty array of ids' },
        { status: 400 }
      );
    }
    const targets = Array.from(new Set(rawTargets as string[]));
    if (targets.length > MAX_FORWARD_TARGETS) {
      return NextResponse.json(
        {
          error: `A message can be forwarded to at most ${MAX_FORWARD_TARGETS} chats at once`,
        },
        { status: 400 }
      );
    }

    // The source goes through the caller's RLS: a message in a thread
    // they cannot see (migrations 042–044) simply isn't found.
    const { data: source, error: sourceError } = await supabase
      .from('messages')
      .select(
        'id, conversation_id, content_type, content_text, media_url, media_type, created_at, provider, channel_id, sender_type'
      )
      .eq('id', messageId)
      .maybeSingle();
    if (sourceError) return unreadable('message', sourceError);
    const { data: sourceConversation, error: conversationError } = source
      ? await supabase
          .from('conversations')
          .select('id')
          .eq('id', source.conversation_id)
          .eq('account_id', accountId)
          .maybeSingle()
      : { data: null, error: null };
    if (conversationError) return unreadable('chat', conversationError);

    if (!source || !sourceConversation) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    const plan = planForward(source);
    if (!plan.ok) {
      return NextResponse.json(
        { error: REASON_TEXT[plan.reason] },
        { status: 400 }
      );
    }

    // Same visibility rule for the destinations: a colleague's chat the
    // caller cannot open is reported as not found, never sent to.
    const { data: visible, error: targetsError } = await supabase
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .in('id', targets);
    if (targetsError) return unreadable('targets', targetsError);
    const visibleIds = new Set((visible ?? []).map((c) => c.id as string));

    const results: ForwardTargetResult[] = [];
    const sendable = targets.filter((id) => {
      if (visibleIds.has(id)) return true;
      results.push({
        conversation_id: id,
        ok: false,
        error: 'Conversation not found',
      });
      return false;
    });

    // Attachments: make them fetchable once, before any send, rather
    // than re-hosting per target.
    let mediaUrl = plan.mediaUrl;
    if (mediaUrl && sendable.length > 0) {
      const channels = await loadChannels(supabase, accountId);
      // The exact number that carried the source (migration 060), else
      // one of its provider — media ids belong to the gateway that
      // issued them.
      const channel =
        (source.channel_id
          ? channels.find((c) => c.id === source.channel_id)
          : undefined) ??
        (isWhatsAppProvider(source.provider)
          ? pickByProvider(channels, source.provider)
          : null) ??
        primaryChannel(channels);
      if (!channel) {
        throw new ChannelError(
          'whatsapp_not_configured',
          'WhatsApp is not connected',
          400
        );
      }
      const media = await resolveForwardMediaUrl({
        accountId,
        sourceMessageId: source.id,
        mediaUrl,
        fromCustomer: source.sender_type === 'customer',
        mimeType: source.media_type,
        filename: plan.filename,
        channel,
      });
      if (!media.ok && media.reason === 'refused') {
        return NextResponse.json(
          { error: REASON_TEXT.unsupported_type },
          { status: 400 }
        );
      }
      if (!media.ok) {
        return NextResponse.json(
          {
            error:
              'The attachment could not be retrieved for forwarding — it may have expired at WhatsApp.',
          },
          { status: 502 }
        );
      }
      mediaUrl = media.url;
    }

    // Sequential on purpose: at most five sends, and each draws on the
    // same per-user budget as the composer so Forward can't be used to
    // out-send it.
    const stopAt = Date.now() + FORWARD_BUDGET_MS;
    for (const conversationId of sendable) {
      // A slow gateway must not run into the proxy's timeout, which would
      // hide what was already sent.
      if (Date.now() > stopAt) {
        results.push({
          conversation_id: conversationId,
          ok: false,
          error: 'Not sent: WhatsApp is answering slowly. Try again.',
        });
        continue;
      }
      const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send);
      if (!limit.success) {
        results.push({
          conversation_id: conversationId,
          ok: false,
          error: 'Rate limit exceeded — try again in a minute',
        });
        continue;
      }
      try {
        const sent = await sendMessageToConversation(supabase, accountId, {
          conversationId,
          messageType: plan.messageType,
          contentText: plan.contentText,
          mediaUrl,
          filename: plan.filename,
          senderUserId: userId,
          forwarded: true,
        });
        results.push({
          conversation_id: conversationId,
          ok: true,
          message_id: sent.messageId,
        });
      } catch (err) {
        // One target never fails the batch: the answer for the others
        // would be lost, and forwarding again would reach them twice. A
        // hard restriction (204) carries what the composer's card needs.
        if (err instanceof RestrictedSendError) {
          results.push({
            conversation_id: conversationId,
            ok: false,
            ...err.toBody(),
          });
          continue;
        }
        const known = err instanceof SendMessageError;
        if (!known) console.error('[whatsapp/forward] target failed:', err);
        results.push({
          conversation_id: conversationId,
          ok: false,
          error: known
            ? (err.reason ?? err.message)
            : 'The message could not be sent',
          ...(known &&
            err.notOnWhatsApp && { not_on_whatsapp: err.notOnWhatsApp }),
          // A timeout, or anything unexpected: it may be in the chat.
          ...(known && err.definite ? {} : { maybeSent: true }),
        });
      }
    }

    // Keep the caller's order, not the order failures were discovered in.
    results.sort(
      (a, b) =>
        targets.indexOf(a.conversation_id) - targets.indexOf(b.conversation_id)
    );
    return NextResponse.json({ results });
  } catch (error) {
    if (error instanceof ChannelError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    }
    console.error('Error in WhatsApp forward POST:', error);
    return toErrorResponse(error);
  }
}
