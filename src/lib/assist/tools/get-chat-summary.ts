import type { ToolHandler } from '../router';
import {
  argObject,
  asData,
  assertCaller,
  cleanText,
  isUuid,
  onlyKeys,
  ToolArgError,
  type ReadToolDeps,
} from './common';

export const CHAT_MESSAGES_MAX = 15;
const SNIPPET_CHARS = 240;

/**
 * The latest messages of a customer's COMPANY chat, as the caller's RLS
 * shows them (a personal chat is never offered). Text only, masked and
 * clipped; media and templates appear as their type. Customers write
 * this text, so it is the most injection-prone thing a tool returns:
 * the result note says so, and the system prompt says to ignore it.
 */
export function getChatSummaryTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['contactId', 'limit']);
    if (!isUuid(args.contactId))
      throw new ToolArgError('contactId must be a contact id');
    let limit = 8;
    if (args.limit !== undefined) {
      if (
        !Number.isInteger(args.limit) ||
        (args.limit as number) < 1 ||
        (args.limit as number) > CHAT_MESSAGES_MAX
      )
        throw new ToolArgError(`limit must be 1-${CHAT_MESSAGES_MAX}`);
      limit = args.limit as number;
    }

    const chat = await deps.rls
      .from('conversations')
      .select('id, status, last_message_at')
      .eq('contact_id', args.contactId)
      .is('personal_owner_id', null)
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle();
    const conv = chat.data as { id?: unknown } | null;
    if (chat.error || !conv || typeof conv.id !== 'string')
      throw new ToolArgError('chat not found');

    const msgs = await deps.rls
      .from('messages')
      .select('sender_type, content_type, content_text, created_at')
      .eq('conversation_id', conv.id)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (msgs.error) throw new ToolArgError('lookup failed');

    const rows = ((msgs.data ?? []) as Record<string, unknown>[]).reverse();
    return asData({
      conversationId: conv.id,
      messages: rows.map((m) => ({
        from: m.sender_type === 'customer' ? 'customer' : 'staff or bot',
        at: typeof m.created_at === 'string' ? m.created_at : null,
        type: typeof m.content_type === 'string' ? m.content_type : null,
        text: cleanText(m.content_text, SNIPPET_CHARS),
      })),
    });
  };
}
