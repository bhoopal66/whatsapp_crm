import { CaseInbox } from '@/lib/cases/inbox';
import type { ToolHandler } from '../router';
import {
  argObject,
  asData,
  assertCaller,
  isUuid,
  maskPhone,
  onlyKeys,
  ToolArgError,
  type ReadToolDeps,
} from './common';

/** One contact: who, owner, consent flags, chat state, open cases. */
export function getContactTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['contactId']);
    if (!isUuid(args.contactId))
      throw new ToolArgError('contactId must be a contact id');
    const id = args.contactId;

    // RLS decides: a contact the caller cannot see reads as "not found".
    const c = await deps.rls
      .from('contacts')
      .select(
        'id, name, company, phone, user_id, lead_source, opted_out_at, do_not_contact_at, created_at'
      )
      .eq('id', id)
      .maybeSingle();
    if (c.error || !c.data) throw new ToolArgError('contact not found');
    const row = c.data as Record<string, unknown>;

    // The company chat only (personal chats are the owner's own), newest first.
    const chat = await deps.rls
      .from('conversations')
      .select('id, status, assigned_agent_id, last_message_at')
      .eq('contact_id', id)
      .is('personal_owner_id', null)
      .order('last_message_at', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle();

    // Cases: Postgres filters by the caller's case role. A failure here
    // reports "unknown", never zero.
    let openCases: number | null = null;
    try {
      const page = await new CaseInbox(deps.admin).list(
        deps.userId,
        deps.accountId,
        { includeClosed: false, snoozed: 'all' },
        { limit: 200 }
      );
      openCases =
        page.nextCursor === null
          ? page.rows.filter((r) => r.contactId === id).length
          : null;
    } catch {
      openCases = null;
    }

    const chatRow = chat.data as Record<string, unknown> | null;
    return asData({
      id,
      name: str(row.name),
      company: str(row.company),
      phone: maskPhone(str(row.phone)),
      ownerId: str(row.user_id),
      leadSource: str(row.lead_source),
      optedOut: row.opted_out_at != null,
      doNotContact: row.do_not_contact_at != null,
      createdAt: str(row.created_at),
      chat: chatRow
        ? {
            status: str(chatRow.status),
            assigneeId: str(chatRow.assigned_agent_id),
            lastMessageAt: str(chatRow.last_message_at),
          }
        : null,
      openCases,
    });
  };
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
