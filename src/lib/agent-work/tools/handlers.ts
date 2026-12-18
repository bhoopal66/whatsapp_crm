/**
 * The handlers behind phase 4a's queue tools (docs/agents/agent-work.md,
 * "Phase 4a"). They run only when the assistant gate consumed the
 * approver's confirmation (`runApprovedProposal`), as the approver, and
 * each makes one task the way a person's own task is made
 * (`POST /api/tasks`): the body checked by `parseCreateTaskBody`, then
 * inserted through the approver's own client, so 085's insert policy
 * and `tasks_guard` decide as for their own click (source `manual`,
 * kind `follow_up`, `created_by` and assignee the approver).
 *
 * meeting_action_task
 *   1. the session read through the approver's client (359: its sender
 *      and owners/admins read it), in their ACTIVE workspace, its notes
 *      `ready` and the item there: else NOT_FOUND (an erased meeting
 *      leaves nothing to read);
 *   2. the title is the item's text, one line, within the title limit;
 *      due the end of its day only when `due` is an exact date;
 *   3. linked to the session's contact only when the approver can link
 *      it (`can_link_task`, asked as them); otherwise no link, never a
 *      refusal.
 *
 * flow_failure_task
 *   1. the flow read through the approver's client, in their ACTIVE
 *      workspace: else NOT_FOUND;
 *   2. its failed runs since `since`, counted on the service role (an
 *      agent's RLS shows only the runs of chats they can open), scoped
 *      to that flow and workspace: the count and the newest one's step
 *      only, never `vars`, messages or the customer. None: CHANGED;
 *   3. the task, no contact link, due the next day at 09:00. The flow
 *      itself is never paused, edited or archived.
 *
 * Each refusal is thrown as its code (the router audits the error).
 * Nothing here sends anything to anyone, or to an AI.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { ToolHandler } from '@/lib/assist/router';
import { notesFromJson } from '@/lib/notetaker/notes-format';
import { parseCreateTaskBody } from '@/lib/tasks/requests';

import {
  flowFailureDue,
  flowFailureTitle,
  meetingTaskDue,
  meetingTaskTitle,
} from './task-text';
import {
  parseFlowFailureArgs,
  parseMeetingTaskArgs,
  type AgentTaskTool,
} from './tools';

/** Every code the handlers throw (the router's error message). */
export const AGENT_TASK_ERROR_CODES = [
  'bad_args',
  'not_found',
  'changed',
  'task_failed',
] as const;
export type AgentTaskErrorCode = (typeof AGENT_TASK_ERROR_CODES)[number];

export class AgentTaskError extends Error {
  constructor(readonly code: AgentTaskErrorCode) {
    super(code);
    this.name = 'AgentTaskError';
  }
}

export interface AgentTaskDeps {
  now: () => Date;
}

export interface AgentTaskScope {
  /** The approver's ACTIVE workspace. */
  accountId: string;
  userId: string;
  /** The proposal's record (the session or the flow): the call must name it. */
  recordId: string;
  /** The approver's own client (RLS): every read of words, and the task. */
  userClient: SupabaseClient;
  /** The service role: the flow's failed runs, counted, only. */
  admin: SupabaseClient;
  deps?: Partial<AgentTaskDeps>;
}

const sameId = (a: unknown, b: string) =>
  typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

export function agentTaskHandlers(
  scope: AgentTaskScope
): Record<AgentTaskTool, ToolHandler> {
  const now = scope.deps?.now ?? (() => new Date());
  const fail = (code: AgentTaskErrorCode) => new AgentTaskError(code);
  const { userClient, admin, accountId, userId } = scope;

  /** One task as the approver's own: their policy, their trigger. */
  async function createTask(t: {
    title: string;
    dueAt: string | null;
    contactId: string | null;
  }): Promise<{ taskId: string }> {
    const parsed = parseCreateTaskBody(
      {
        title: t.title,
        kind: 'follow_up',
        source: 'manual',
        contactId: t.contactId,
        dueAt: t.dueAt,
        assignedTo: userId,
      },
      userId
    );
    if (!parsed.ok) throw fail('task_failed');
    const { data, error } = await userClient
      .from('tasks')
      .insert({ ...parsed.values, account_id: accountId, created_by: userId })
      .select('id')
      .single();
    const id = (data as { id?: unknown } | null)?.id;
    if (error || typeof id !== 'string') throw fail('task_failed');
    return { taskId: id };
  }

  /** The contact, when the approver may link a task to it (085's can_link_task); else none. */
  async function linkable(contactId: unknown): Promise<string | null> {
    if (typeof contactId !== 'string' || contactId === '') return null;
    try {
      const { data, error } = await userClient.rpc('can_link_task', {
        p_task_id: null,
        p_account_id: accountId,
        p_contact_id: contactId,
        p_conversation_id: null,
        p_deal_id: null,
      });
      return !error && data === true ? contactId : null;
    } catch {
      return null;
    }
  }

  return {
    meeting_action_task: async (raw) => {
      const args = parseMeetingTaskArgs(raw);
      if (!args || !sameId(args.sessionId, scope.recordId))
        throw fail('bad_args');

      // 1. The session as the approver reads it, in the ACTIVE workspace.
      const { data: session, error } = await userClient
        .from('notetaker_sessions')
        .select('id, account_id, contact_id, notes, notes_status')
        .eq('id', args.sessionId)
        .maybeSingle();
      if (error) throw fail('task_failed');
      const s = session as {
        account_id?: unknown;
        contact_id?: unknown;
        notes?: unknown;
        notes_status?: unknown;
      } | null;
      if (!s || !sameId(s.account_id, accountId) || s.notes_status !== 'ready')
        throw fail('not_found');
      const item = notesFromJson(s.notes)?.actionItems[args.itemIndex];
      if (!item) throw fail('not_found');

      // 2. The item's words, as the person would type them.
      const title = meetingTaskTitle(item.task);
      if (!title) throw fail('not_found');

      // 3. On the meeting's customer only when the approver may link it.
      return createTask({
        title,
        dueAt: meetingTaskDue(item.due),
        contactId: await linkable(s.contact_id),
      });
    },

    flow_failure_task: async (raw) => {
      const args = parseFlowFailureArgs(raw);
      if (!args || !sameId(args.flowId, scope.recordId)) throw fail('bad_args');

      // 1. The flow as the approver reads it, in the ACTIVE workspace,
      //    before any service-role call.
      const { data: flow, error } = await userClient
        .from('flows')
        .select('id, account_id, name')
        .eq('id', args.flowId)
        .maybeSingle();
      if (error) throw fail('task_failed');
      const f = flow as { account_id?: unknown; name?: unknown } | null;
      if (!f || !sameId(f.account_id, accountId)) throw fail('not_found');

      // 2. Its failed runs since then: a count and the newest one's step.
      const {
        data: runs,
        error: runsError,
        count,
      } = await admin
        .from('flow_runs')
        .select('current_node_key', { count: 'exact' })
        .eq('account_id', accountId)
        .eq('flow_id', args.flowId)
        .eq('status', 'failed')
        .gte('ended_at', args.since)
        .order('ended_at', { ascending: false })
        .limit(1);
      if (runsError || typeof count !== 'number') throw fail('task_failed');
      if (count < 1) throw fail('changed');
      const step = ((runs ?? []) as Array<{ current_node_key?: unknown }>)[0]
        ?.current_node_key;

      // 3. The task: no contact, due tomorrow morning.
      return createTask({
        title: flowFailureTitle({
          name: typeof f.name === 'string' ? f.name : '',
          failed: count,
          since: args.since,
          lastStep: typeof step === 'string' && step !== '' ? step : null,
        }),
        dueAt: flowFailureDue(now()),
        contactId: null,
      });
    },
  } satisfies Record<AgentTaskTool, ToolHandler>;
}
