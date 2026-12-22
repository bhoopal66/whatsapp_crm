import { NextResponse, after } from 'next/server';
import { suggestReminderForMessage } from '@/lib/reminders/suggest';
import { createClient } from '@/lib/supabase/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import {
  sendMessageToConversation,
  validateSendMessageParams,
  SendMessageError,
  RestrictedSendError,
  isPersonalChatRefusal,
} from '@/lib/whatsapp/send-message';
import { isWhatsAppProvider, loadChannels } from '@/lib/whatsapp/channels';
import { isSendOrigin } from '@/lib/whatsapp/send-origin';
import {
  HR_TEMPLATE_REFUSAL_CODE,
  hrTemplateRefusalMessage,
  refusesHrTemplate,
} from '@/lib/whatsapp/hr-templates';

// The dashboard's outbound-send endpoint. It owns auth, per-user rate
// limiting, and the two ways the UI targets a thread — an existing
// `conversation_id` (inbox) or a `contact_id` (Contact detail →
// find-or-create the conversation). The actual Meta plumbing (validate
// → send → persist → pause flows) lives in the shared
// `sendMessageToConversation` core, which the public `/api/v1/messages`
// endpoint reuses. This route is a thin adapter: resolve the
// conversation, delegate, then map `SendMessageError` back onto the
// dashboard's internal `{ error }` shape, with the `code` and
// `retryable` the inbox's Retry reads (see `sendErrorResponse`).
export async function POST(request: Request) {
  try {
    // Requires the 'agent' role, matching both `canSendMessages` and the
    // `messages_insert` RLS policy (migration 284).
    //
    // Resolving `account_id` off the profile — which any 'viewer' has —
    // was previously the only gate. RLS did block the message INSERT, but
    // the send core calls Meta BEFORE it persists, so a viewer's request
    // still delivered a real WhatsApp message to the customer and merely
    // failed to record it (surfacing as "sent to Meta but failed to save
    // to DB"). RLS can't un-send that, so the role check belongs here.
    const { supabase, accountId, userId, role, department } =
      await requireRole('agent');

    // Per-user rate limit. Bucket key is scoped to this route so
    // `/broadcast` has an independent budget.
    const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send);
    if (!limit.success) {
      return rateLimitResponse(limit);
    }

    const body = await request.json();
    const {
      // `conversation_id` targets an existing thread (inbox). `contact_id`
      // lets a caller initiate from a contact that may have no conversation
      // yet (Contact detail → Send template) — we find-or-create one below.
      conversation_id: conversationIdInput,
      contact_id,
      message_type,
      content_text,
      media_url,
      filename,
      template_name,
      template_language,
      // The row the person picked. Two teammates can each hold a template
      // of one name and language; an older client sends none.
      template_id,
      template_params,
      template_message_params,
      interactive_payload,
      reply_to_message_id,
      // Optional `'whapi' | 'meta'`: pin the send to that number. The
      // Contact detail view sends a plain message on Whapi and a
      // template on Meta; the inbox composer leaves it unset and lets
      // the reply follow the customer's number.
      provider,
      // Optional: the number the Contact detail view named for a new chat
      // (`SendMessageParams.shownChannelId`).
      start_channel_id,
      // Optional `'missed_call_draft'`: the composer's text came from
      // the missed-call WhatsApp draft (module 015), so the consent
      // register is re-checked before the gateway. Typed replies omit it.
      origin,
      // Optional `true` with `contact_id`: "message from my WhatsApp" —
      // the send goes into the caller's personal chat with this contact
      // (migration 191), on their own personal number.
      personal,
    } = body;

    if ((!conversationIdInput && !contact_id) || !message_type) {
      return NextResponse.json(
        {
          error:
            'Either conversation_id or contact_id, plus message_type, are required',
        },
        { status: 400 }
      );
    }

    if (provider != null && !isWhatsAppProvider(provider)) {
      return NextResponse.json(
        { error: "provider must be 'whapi', 'meta' or 'openwa'" },
        { status: 400 }
      );
    }

    if (personal != null && typeof personal !== 'boolean') {
      return NextResponse.json(
        { error: 'personal must be a boolean' },
        { status: 400 }
      );
    }

    if (origin != null && !isSendOrigin(origin)) {
      return NextResponse.json(
        { error: "origin must be 'missed_call_draft'" },
        { status: 400 }
      );
    }

    // Validate the message shape up front — before the contact_id path
    // finds-or-creates a conversation — so an invalid payload 400s
    // without leaving an orphan empty conversation behind.
    try {
      validateSendMessageParams({
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        templateName: template_name,
        interactivePayload: interactive_payload,
        templateMessageParams: template_message_params,
        accountId,
      });
    } catch (err) {
      if (err instanceof SendMessageError) {
        return sendErrorResponse(err);
      }
      throw err;
    }

    // An `hr_` template is for HR staff, owners and admins only
    // (lib/whatsapp/hr-templates.ts). The picker hides it from everyone
    // else; this refuses a hand-made request too, before a conversation
    // is opened or anything reaches the gateway.
    if (
      message_type === 'template' &&
      refusesHrTemplate(template_name, { role, department })
    ) {
      return NextResponse.json(
        {
          error: hrTemplateRefusalMessage(template_name),
          code: HR_TEMPLATE_REFUSAL_CODE,
          retryable: false,
        },
        { status: 403 }
      );
    }

    // Resolve the target conversation. With `conversation_id` we load the
    // existing thread; with `contact_id` we find-or-create one for the
    // contact so a business-initiated template send (Contact detail view)
    // reuses the shared send core below.
    let conversationId: string | null = null;

    if (conversationIdInput) {
      const { data, error: convError } = await supabase
        .from('conversations')
        .select('id')
        .eq('id', conversationIdInput)
        .eq('account_id', accountId)
        .single();

      if (convError || !data) {
        return NextResponse.json(
          { error: 'Conversation not found' },
          { status: 404 }
        );
      }
      conversationId = data.id;
    } else {
      // contact_id path: verify the contact is in this account first so a
      // caller can't open a conversation against someone else's contact.
      const { data: contactRow, error: contactErr } = await supabase
        .from('contacts')
        .select('id')
        .eq('id', contact_id)
        .eq('account_id', accountId)
        .maybeSingle();

      if (contactErr || !contactRow) {
        return NextResponse.json(
          { error: 'Contact not found' },
          { status: 404 }
        );
      }

      // "Message from my WhatsApp": only for someone with a personal
      // number of their own connected in this workspace.
      let personalChannelId: string | null = null;
      if (personal === true) {
        const own = (await loadChannels(supabase, accountId)).find(
          (c) => c.isPersonal && c.personalUserId === userId
        );
        if (!own) {
          return NextResponse.json(
            {
              error: 'You have no personal WhatsApp number connected.',
              code: 'no_personal_number',
            },
            { status: 409 }
          );
        }
        personalChannelId = own.id;
      }

      let resolved: string | null;
      try {
        resolved = personalChannelId
          ? await findOrCreatePersonalConversation(
              supabase,
              accountId,
              userId,
              contact_id,
              personalChannelId
            )
          : await findOrCreateConversation(
              supabase,
              accountId,
              userId,
              contact_id
            );
      } catch (err) {
        // Map SendMessageError here rather than letting it reach the
        // outer catch, which collapses everything unknown to a generic
        // 500 and would throw away the "ask an admin" wording.
        if (err instanceof SendMessageError) {
          return sendErrorResponse(err);
        }
        throw err;
      }
      if (!resolved) {
        return NextResponse.json(
          { error: 'Failed to open a conversation for this contact' },
          { status: 500 }
        );
      }
      conversationId = resolved;
    }

    if (!conversationId) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      );
    }

    // Delegate to the shared send core (validates, sends to Meta with
    // phone-variant retry, persists, pauses active flow runs). Its
    // `SendMessageError` carries a machine code + HTTP status; the
    // dashboard maps it to the internal `{ error }` shape.
    try {
      const result = await sendMessageToConversation(supabase, accountId, {
        conversationId,
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        filename,
        templateName: template_name,
        templateLanguage: template_language,
        templateId: typeof template_id === 'string' ? template_id : null,
        templateParams: template_params,
        templateMessageParams: template_message_params,
        interactivePayload: interactive_payload,
        replyToMessageId: reply_to_message_id,
        provider: provider ?? null,
        shownChannelId:
          typeof start_channel_id === 'string' ? start_channel_id : null,
        // Stamp the human behind the send. Nothing used to record it,
        // so a thread worked by an agent who never assigned it to
        // themselves had no name anywhere in the UI — the Inbox header
        // now reads this back through `resolveConversationHandler`.
        senderUserId: userId,
        respectConsent: origin === 'missed_call_draft',
      });

      // Reminder suggestions (migration 197): a person's own text that names
      // a later time may get "Add reminder" under it. After the response,
      // awaited inside after(); never for templates, media, interactive or
      // personal-number sends.
      if (
        message_type === 'text' &&
        personal !== true &&
        typeof content_text === 'string' &&
        content_text.trim()
      ) {
        after(() =>
          suggestReminderForMessage({
            accountId,
            conversationId,
            messageId: result.messageId,
            text: content_text,
            side: 'agent',
            messageAt: new Date().toISOString(),
          })
        );
      }

      return NextResponse.json({
        success: true,
        // Found or created here for a send by `contact_id`.
        conversation_id: conversationId,
        message_id: result.messageId,
        whatsapp_message_id: result.whatsappMessageId,
      });
    } catch (err) {
      if (err instanceof SendMessageError) {
        return sendErrorResponse(err, conversationId);
      }
      throw err;
    }
  } catch (error) {
    // requireRole throws Unauthorized/Forbidden; toErrorResponse maps
    // those to 401/403 and collapses anything else to a generic 500.
    console.error('Error in WhatsApp send POST:', error);
    return toErrorResponse(error);
  }
}

/**
 * The dashboard's `{ error }` for a `SendMessageError`, plus what the
 * inbox needs to decide on a Retry (`lib/inbox/failed-send.ts`):
 *
 *   - `code`, the machine code, so `db_error` ("sent but not saved")
 *     is told apart without parsing the wording.
 *   - `retryable`, true only when the message certainly did not reach
 *     the customer. A `whatsapp_error` after a timeout or a gateway 5xx
 *     may already have been delivered, and sending it again would reach
 *     the customer twice.
 *   - `not_on_whatsapp`, the number written to, when WhatsApp has no
 *     account for it: the screen says so in the person's own language.
 *   - `down_channel_id`, only when the number the chat is on is down
 *     and nothing went out: the screen may ask whether to switch the chat
 *     (`conversation_id`, which a send by contact did not know) to
 *     another number. Nothing here ever switches it.
 *
 * Dashboard only. The v1 envelope is a published contract and does not
 * carry this.
 */
function sendErrorResponse(err: SendMessageError, conversationId?: string) {
  // A Team activity hard restriction (204): the composer's card needs
  // the rule, its figures and whether an unlock may be asked for.
  if (err instanceof RestrictedSendError) {
    return NextResponse.json(err.toBody(), { status: err.status });
  }
  return NextResponse.json(
    {
      error: err.reason ?? err.message,
      code: err.code,
      retryable: err.definite,
      ...(err.notOnWhatsApp && { not_on_whatsapp: err.notOnWhatsApp }),
      ...(err.downNumber && {
        down_channel_id: err.downNumber.id,
        conversation_id: conversationId,
      }),
    },
    { status: err.status }
  );
}

type SendSupabase = Awaited<ReturnType<typeof createClient>>;

/**
 * Return the contact's conversation id in this account, creating one if
 * it doesn't exist yet. Mirrors the webhook's find-or-create so an
 * inbound-then-outbound (or outbound-first) sequence converges on a single
 * thread per contact. Runs under the caller's RLS — the conversations_insert
 * policy requires account agent membership, which the caller already is.
 *
 * A conversation created here starts assigned to whoever opened it. This
 * is the outbound path — an agent picking a contact and writing first —
 * so there is a right answer to "whose chat is this" from the very first
 * message, and the inbox shows a name instead of Unassigned. The inbound
 * path deliberately does NOT do this: a message from a stranger arrives
 * unowned and belongs in the triage queue until someone takes it.
 *
 * It is a starting point, not a lock. Admins reassign to anyone and team
 * leaders within their own team, both enforced by the assignment trigger
 * (migrations 042 and 044); self-assigning here is what that trigger
 * permits for every member anyway, so this needs no new privilege.
 */
async function findOrCreateConversation(
  supabase: SendSupabase,
  accountId: string,
  userId: string,
  contactId: string
): Promise<string | null> {
  // The company chat: a contact's personal chats (migration 191) are
  // separate threads and never picked here.
  const { data: existing } = await supabase
    .from('conversations')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .is('personal_owner_id', null)
    .maybeSingle();

  if (existing) return existing.id;

  const { data: created, error } = await supabase
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: userId,
      contact_id: contactId,
      assigned_agent_id: userId,
    })
    .select('id')
    .single();

  if (error) {
    // 23505 = unique_violation on (account_id, contact_id). Since
    // migration 042 a conversation is only visible to its owner, its
    // assignee and admins — so the SELECT above can come back empty
    // for a thread that genuinely exists and belongs to a colleague.
    // The insert then collides with the index. Say what actually
    // happened instead of reporting a generic failure: the caller has
    // done nothing wrong and needs an admin to hand them the chat.
    if (error.code === '23505') {
      throw new SendMessageError(
        'conversation_not_yours',
        'This contact already has a conversation owned by someone else. Ask an admin to assign it to you.',
        409
      );
    }
    console.error(
      'Error creating conversation for contact send:',
      error.message
    );
    return null;
  }

  return created.id;
}

/**
 * The caller's personal chat (migration 191) with this contact, found or
 * created on their own personal number, owned by and assigned to them.
 * Under the caller's RLS: an owner always sees their own personal chat,
 * so a unique violation here is a concurrent create, re-read once.
 */
async function findOrCreatePersonalConversation(
  supabase: SendSupabase,
  accountId: string,
  userId: string,
  contactId: string,
  channelId: string
): Promise<string | null> {
  const find = () =>
    supabase
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .eq('personal_owner_id', userId)
      .maybeSingle();

  const { data: existing } = await find();
  if (existing) return existing.id;

  const { data: created, error } = await supabase
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: userId,
      contact_id: contactId,
      assigned_agent_id: userId,
      personal_owner_id: userId,
      channel_id: channelId,
    })
    .select('id')
    .single();

  if (error) {
    if (error.code === '23505') {
      const { data: raced } = await find();
      if (raced) return raced.id;
    }
    if (isPersonalChatRefusal(error)) {
      throw new SendMessageError(
        'personal_chat',
        'This WhatsApp number cannot be used for this chat.',
        409
      );
    }
    console.error(
      'Error creating personal conversation for contact send:',
      error.message
    );
    return null;
  }

  return created.id;
}
