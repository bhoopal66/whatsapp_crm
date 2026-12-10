import { MemoryStore } from '@/lib/memory/store';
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

export const NOTES_MAX = 8;

/**
 * Staff notes and facts kept for ONE customer (CRM memory, already
 * redacted when stored). The contact is loaded with the caller's RLS
 * client first; the memory functions then apply their own read rule
 * with the caller as the actor.
 */
export function searchNotesTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    onlyKeys(args, ['contactId', 'query', 'limit']);
    if (!isUuid(args.contactId))
      throw new ToolArgError('contactId must be a contact id');
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (query.length < 1 || query.length > 200)
      throw new ToolArgError('query must be 1-200 characters');
    let limit = 5;
    if (args.limit !== undefined) {
      if (
        !Number.isInteger(args.limit) ||
        (args.limit as number) < 1 ||
        (args.limit as number) > NOTES_MAX
      )
        throw new ToolArgError(`limit must be 1-${NOTES_MAX}`);
      limit = args.limit as number;
    }

    const c = await deps.rls
      .from('contacts')
      .select('id, account_id')
      .eq('id', args.contactId)
      .maybeSingle();
    const row = c.data as { id?: unknown; account_id?: unknown } | null;
    if (c.error || !row || row.account_id !== deps.accountId)
      throw new ToolArgError('contact not found');

    const items = await new MemoryStore(deps.admin).recall(
      deps.userId,
      deps.accountId,
      query,
      limit,
      [{ type: 'contact', id: args.contactId }]
    );
    return asData({
      notes: items.slice(0, limit).map((i) => ({
        kind: i.kind,
        // Staff-verified or still untrusted (written by a bot or an import).
        trust: i.trust,
        text: cleanText(i.content, 400),
        at: i.createdAt.toISOString(),
      })),
    });
  };
}
