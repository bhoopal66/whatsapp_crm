import { caseInbox } from '@/lib/cases/server';
import type { ToolHandler } from '@/lib/assist/router';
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
import { latestSalesChat } from './sales-chat';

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
        'id, account_id, name, company, phone, user_id, lead_source, opted_out_at, do_not_contact_at, created_at'
      )
      .eq('id', id)
      .maybeSingle();
    if (c.error) throw new Error(`contacts: ${c.error.code}`);
    const row = c.data as Record<string, unknown> | null;
    if (!row || row.account_id !== deps.accountId)
      throw new ToolArgError('contact not found');

    // The latest company SALES chat only: a personal, HR or other
    // department's chat reads as no chat (`latestSalesChat`).
    const chat = await latestSalesChat(deps, id);

    // Cases: Postgres filters by the caller's case role. A failure here
    // reports "unknown", never zero.
    let openCases: number | null = null;
    try {
      const page = await caseInbox().list(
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
      chat: chat
        ? {
            status: chat.status,
            assigneeId: chat.assignedAgentId,
            lastMessageAt: chat.lastMessageAt,
          }
        : null,
      openCases,
    });
  };
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
