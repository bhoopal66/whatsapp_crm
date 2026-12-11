import { notSalesChat } from '@/lib/ai/not-sales-chat';

import type { ReadToolDeps } from './common';

export interface SalesChatRow {
  id: string;
  status: string | null;
  assignedAgentId: string | null;
  lastMessageAt: string | null;
}

/**
 * The contact's latest COMPANY chat as the caller's RLS shows it, only
 * when it is a sales chat: the bot's rule (`docs/agents/ai.md`, "Sales
 * chats only"). A personal chat, an `inbox_department` other than sales
 * and a chat with an `hr_conversations` row (closed too) answer null,
 * exactly like a chat that does not exist or the caller cannot see.
 * The HR row is asked of the service role (the bot's own check,
 * `notSalesChat`): its policy hides it from someone outside HR, and a
 * refusal must not depend on who asks. A check that cannot be read throws.
 */
export async function latestSalesChat(
  deps: ReadToolDeps,
  contactId: string
): Promise<SalesChatRow | null> {
  const { data, error } = await deps.rls
    .from('conversations')
    .select(
      'id, status, assigned_agent_id, last_message_at, personal_owner_id, inbox_department'
    )
    .eq('contact_id', contactId)
    .is('personal_owner_id', null)
    .order('last_message_at', { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`chat lookup: ${error.code ?? 'failed'}`);
  const row = data as Record<string, unknown> | null;
  if (!row || typeof row.id !== 'string') return null;
  if (row.personal_owner_id != null) return null;
  const why = await notSalesChat(deps.admin, {
    conversationId: row.id,
    inboxDepartment: str(row.inbox_department),
    inboundChannelId: null,
    readOnly: true,
  });
  if (why !== null) return null;
  return {
    id: row.id,
    status: str(row.status),
    assignedAgentId: str(row.assigned_agent_id),
    lastMessageAt: str(row.last_message_at),
  };
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
