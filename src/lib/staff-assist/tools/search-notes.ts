import { loadContactScope, MemoryHttpError } from '@/lib/memory/contact-http';
import { memoryStore } from '@/lib/memory/server';
import type { ToolHandler } from '@/lib/assist/router';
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
 * redacted when stored), read the way the customer page's Memory panel
 * searches them (POST /api/contacts/[id]/memory/search): the contact is
 * loaded with the caller's RLS client in their ACTIVE account first
 * (`loadContactScope`), then `memory_recall_candidates` with the caller
 * as the actor applies `memory_can_read`.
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

    let scope;
    try {
      scope = await loadContactScope(
        { supabase: deps.rls, accountId: deps.accountId },
        args.contactId
      );
    } catch (err) {
      if (err instanceof MemoryHttpError && err.status === 404)
        throw new ToolArgError('contact not found');
      throw err;
    }

    const items = await memoryStore().recall(
      deps.userId,
      deps.accountId,
      query,
      limit,
      [scope]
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
