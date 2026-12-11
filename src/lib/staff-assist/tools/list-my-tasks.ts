import type { ToolHandler } from '@/lib/assist/router';
import {
  argObject,
  asData,
  assertCaller,
  cleanText,
  onlyKeys,
  ToolArgError,
  type ReadToolDeps,
} from './common';

export const MY_TASKS_MAX = 20;
const STATUSES = ['open', 'done', 'all'] as const;

/** The caller's own tasks (assigned to them), soonest due first. */
export function listMyTasksTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['status', 'limit']);
    const status = args.status ?? 'open';
    if (!STATUSES.includes(status as (typeof STATUSES)[number]))
      throw new ToolArgError('status must be open, done or all');
    let limit = 10;
    if (args.limit !== undefined) {
      if (
        !Number.isInteger(args.limit) ||
        (args.limit as number) < 1 ||
        (args.limit as number) > MY_TASKS_MAX
      )
        throw new ToolArgError(`limit must be 1-${MY_TASKS_MAX}`);
      limit = args.limit as number;
    }

    let q = deps.rls
      .from('tasks')
      .select(
        'id, kind, title, due_at, status, contact_id, conversation_id, created_at'
      )
      .eq('account_id', deps.accountId)
      .eq('assigned_to', deps.userId);
    if (status !== 'all') q = q.eq('status', status);
    const { data, error } = await q
      .order('due_at', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(limit + 1);
    if (error) throw new Error(`tasks: ${error.code}`);

    const rows = (data ?? []) as Record<string, unknown>[];
    const now = Date.now();
    const s = (v: unknown) => (typeof v === 'string' ? v : null);
    return asData({
      tasks: rows.slice(0, limit).map((r) => {
        const due = s(r.due_at);
        return {
          id: s(r.id),
          kind: s(r.kind),
          title: cleanText(r.title, 120),
          status: s(r.status),
          dueAt: due,
          overdue: r.status === 'open' && !!due && Date.parse(due) < now,
          contactId: s(r.contact_id),
          conversationId: s(r.conversation_id),
        };
      }),
      truncated: rows.length > limit,
    });
  };
}
