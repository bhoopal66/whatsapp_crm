// ============================================================
// /api/whatsapp/groups/[id]/messages — a group's own chat log (114).
// GET pages it newest-first from the DB and answers oldest-first,
// through the caller's RLS client. POST sends text into the group as
// our number: managers only, not on a group we have left, and where the
// group restricts sending to admins our number must be one. POST takes
// `{ text }` or `{ media }` (an upload of this workspace under
// `chat-media/account-<id>/groups/`, checked by `parseGroupMedia`). At most
// GROUP_SEND_LIMIT sends a minute per group (anti-ban). The row is
// written after the gateway accepts; the webhook echo of the same
// message may win the race, in which case we attribute it (and give
// an attachment's the file the echo lacks).
// ============================================================

import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { normalizeMentions } from '@/lib/groups/mentions';
import {
  GROUP_SEND_LIMIT,
  parseGroupText,
  parseMessagePage,
  requireActive,
  requireGroupAdmin,
} from '@/lib/groups/member-requests';
import {
  channelForGroup,
  groupFailure,
  GroupHttpError,
  groupErrorResponse,
  loadGroupForCaller,
  supabaseAdmin,
} from '@/lib/groups/server';
import {
  groupMediaRowMedia,
  groupMediaRowType,
  GroupMediaInputError,
  parseGroupMedia,
  type GroupOutboundMedia,
} from '@/lib/groups/outbound-media';
import { SEND_UNCONFIRMED } from '@/lib/groups/unconfirmed-sends';
import { olderMessagesGroup } from '@/lib/inbox/pagination';
import { checkRateLimit } from '@/lib/rate-limit';
import { publicSupabaseUrl } from '@/lib/supabase/urls';
import {
  GroupsUnsupportedError,
  sendGroupMedia,
  sendGroupText,
} from '@/lib/whatsapp/groups';
import type { WhatsAppChannel } from '@/lib/whatsapp/channels';
import { isDefiniteSendRefusal } from '@/lib/whatsapp/provider';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

const MESSAGE_COLUMNS =
  'id, group_id, wa_message_id, direction, sender_wa_id, sender_name, sender_user_id, type, body, media, status, created_at';

/**
 * A send that failed without a certain refusal (a timeout, a gateway 5xx,
 * "accepted" with no id) may already be in the group. Wording it as a
 * plain failure invites a second copy, so it gets a code of its own. A
 * logged-out number refuses with whatever its gateway answers then (a 404
 * would read as "the group is gone"), so its stored status names it.
 */
function sendFailure(err: unknown, channel: WhatsAppChannel): unknown {
  if (err instanceof GroupsUnsupportedError) return err;
  if (isDefiniteSendRefusal(err)) {
    if (!isNumberDown(channel)) return err;
    const { status, error } = groupFailure('channel_disconnected');
    return new GroupHttpError(status, 'channel_disconnected', error);
  }
  console.error('[groups] send outcome unknown', err);
  return new GroupHttpError(
    502,
    SEND_UNCONFIRMED,
    'This message may have been sent: check the chat before sending it again'
  );
}

export async function GET(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id } = await params;
    const { before, beforeId, limit } = parseMessagePage(
      new URL(request.url).searchParams
    );
    const group = await loadGroupForCaller(ctx, id);
    let query = ctx.supabase
      .from('whatsapp_group_messages')
      .select(MESSAGE_COLUMNS)
      .eq('account_id', ctx.accountId)
      .eq('group_id', group.id);
    // Arrivals carry whole seconds, so an album shares one: the page
    // continues after the row, not before its second. `lte` repeats the
    // `or` for the index.
    if (before && beforeId) {
      query = query
        .lte('created_at', before)
        .or(olderMessagesGroup({ id: beforeId, created_at: before }));
    } else if (before) {
      query = query.lt('created_at', before);
    }
    const { data, error } = await query
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit + 1);
    if (error) {
      console.error('[groups] messages read failed', error);
      throw new GroupHttpError(503, 'unavailable', 'Could not load messages');
    }
    const rows = (data ?? []) as unknown[];
    return NextResponse.json({
      messages: rows.slice(0, limit).reverse(),
      hasMore: rows.length > limit,
    });
  } catch (err) {
    return groupErrorResponse(err);
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id } = await params;
    const raw = (await request.json().catch(() => null)) as {
      media?: unknown;
      mentions?: unknown;
    } | null;
    let text: string | null = null;
    let media: GroupOutboundMedia | null = null;
    if (raw && raw.media !== undefined) {
      try {
        media = parseGroupMedia(raw.media, ctx.accountId, publicSupabaseUrl());
      } catch (err) {
        if (err instanceof GroupMediaInputError) {
          throw new GroupHttpError(400, 'invalid_body', err.message);
        }
        throw err;
      }
    } else {
      text = parseGroupText(raw).text;
    }
    // @mentions: only numbers the text names as `@<digits>`; junk is dropped.
    const mentions = text ? normalizeMentions(text, raw?.mentions) : [];
    const group = await loadGroupForCaller(ctx, id, { manage: true });
    if (group.settings.send_messages === 'admins') requireGroupAdmin(group);
    else requireActive(group);

    const admin = supabaseAdmin();
    const since = new Date(
      Date.now() - GROUP_SEND_LIMIT.windowMs
    ).toISOString();
    const { count, error: countError } = await admin
      .from('whatsapp_group_messages')
      .select('id', { count: 'exact', head: true })
      .eq('account_id', ctx.accountId)
      .eq('group_id', group.id)
      .eq('direction', 'out')
      .gte('created_at', since);
    if (countError) {
      console.error('[groups] send count failed', countError);
      throw new GroupHttpError(503, 'unavailable', 'Could not check the limit');
    }
    // A failed send leaves no row but reached the gateway all the same.
    const attempts = checkRateLimit(`group-send:${group.id}`, {
      limit: GROUP_SEND_LIMIT.perWindow,
      windowMs: GROUP_SEND_LIMIT.windowMs,
    });
    if ((count ?? 0) >= GROUP_SEND_LIMIT.perWindow || !attempts.success) {
      throw new GroupHttpError(
        429,
        'rate_limited',
        'This group is receiving messages too fast; wait a minute'
      );
    }

    const channel = await channelForGroup(group);
    let sent: { messageId: string };
    try {
      sent = media
        ? await sendGroupMedia({
            channel,
            groupId: group.wa_group_id,
            kind: media.kind,
            link: media.url,
            caption: media.caption ?? undefined,
            filename: media.filename ?? undefined,
            mimeType: media.mimeType ?? undefined,
          })
        : await sendGroupText({
            channel,
            groupId: group.wa_group_id,
            text: text ?? '',
            ...(mentions.length > 0 ? { mentions } : {}),
          });
    } catch (err) {
      throw sendFailure(err, channel);
    }

    const { data: me } = await admin
      .from('profiles')
      .select('full_name')
      .eq('account_id', ctx.accountId)
      .eq('user_id', ctx.userId)
      .maybeSingle();
    const senderName =
      (me as { full_name: string | null } | null)?.full_name ?? null;

    const { data: inserted, error: insertError } = await admin
      .from('whatsapp_group_messages')
      .upsert(
        {
          account_id: ctx.accountId,
          group_id: group.id,
          wa_message_id: sent.messageId,
          direction: 'out',
          sender_user_id: ctx.userId,
          sender_name: senderName,
          type: media ? groupMediaRowType(media.kind) : 'text',
          body: media ? media.caption : text,
          ...(media ? { media: groupMediaRowMedia(media) } : {}),
          status: 'sent',
        },
        { onConflict: 'group_id,wa_message_id', ignoreDuplicates: true }
      )
      .select(MESSAGE_COLUMNS);
    if (insertError) {
      // The message went out; failing here would invite a resend.
      console.error('[groups] sent message not recorded', insertError);
    } else if ((inserted ?? []).length === 0) {
      // The webhook echo won the race: attribute its row. An echo of an
      // attachment carries no file, so it gets ours too, or the sender's
      // own attachment would read as unavailable for good.
      const { error } = await admin
        .from('whatsapp_group_messages')
        .update({
          sender_user_id: ctx.userId,
          sender_name: senderName,
          ...(media
            ? {
                type: groupMediaRowType(media.kind),
                body: media.caption,
                media: groupMediaRowMedia(media),
              }
            : {}),
        })
        .eq('group_id', group.id)
        .eq('wa_message_id', sent.messageId);
      if (error) console.error('[groups] attribution failed', error);
      // An echo stored before this insert has no status, and receipts
      // only advance pending/sent: give it one without touching a row
      // a receipt already moved.
      const { error: statusError } = await admin
        .from('whatsapp_group_messages')
        .update({ status: 'sent' })
        .eq('group_id', group.id)
        .eq('wa_message_id', sent.messageId)
        .is('status', null);
      if (statusError) console.error('[groups] status failed', statusError);
    }
    const { data: row } = await admin
      .from('whatsapp_group_messages')
      .select(MESSAGE_COLUMNS)
      .eq('group_id', group.id)
      .eq('wa_message_id', sent.messageId)
      .maybeSingle();
    return NextResponse.json({ message: row });
  } catch (err) {
    return groupErrorResponse(err);
  }
}
