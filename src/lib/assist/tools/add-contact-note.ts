import { hasMinRole } from '@/lib/auth/roles';
import { MemoryStore } from '@/lib/memory/store';
import { addStaffMemory } from '@/lib/memory/staff';
import type { ToolHandler } from '../router';
import {
  argObject,
  asData,
  assertCaller,
  isUuid,
  onlyKeys,
  ToolArgError,
  type ReadToolDeps,
} from './common';

export const NOTE_MAX_CHARS = 1000;

/**
 * WRITE: add a staff note to one customer's CRM memory. Registered WRITE,
 * so the assistant runs in supervised mode and this handler only ever
 * runs after a person confirmed that exact call (the guard consumes the
 * confirmation first). The note goes through the same path as the
 * customer page's "add note": vault tokenising, then the memory
 * redactor, then a verified put attributed to the caller. The result
 * does not echo the note.
 */
export function addContactNoteTool(deps: ReadToolDeps): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    // Fail closed: no role, or a role below agent, is no write access.
    if (!deps.role || !hasMinRole(deps.role, 'agent') || !deps.staffMemory)
      throw new ToolArgError('not available');
    const args = argObject(rawArgs);
    onlyKeys(args, ['contactId', 'note']);
    if (!isUuid(args.contactId))
      throw new ToolArgError('contactId must be a contact id');
    const note = typeof args.note === 'string' ? args.note.trim() : '';
    if (note.length < 1 || note.length > NOTE_MAX_CHARS)
      throw new ToolArgError(`note must be 1-${NOTE_MAX_CHARS} characters`);

    // The contact the caller can see, in their active workspace.
    const c = await deps.rls
      .from('contacts')
      .select('id, account_id')
      .eq('id', args.contactId)
      .maybeSingle();
    const row = c.data as { id?: unknown; account_id?: unknown } | null;
    if (c.error || !row || row.account_id !== deps.accountId)
      throw new ToolArgError('contact not found');

    const scope = { type: 'contact' as const, id: args.contactId };
    if (
      !(await new MemoryStore(deps.admin).canRead(
        deps.userId,
        deps.accountId,
        scope
      ))
    )
      throw new ToolArgError('contact not found');

    const result = await addStaffMemory(deps.staffMemory, {
      accountId: deps.accountId,
      userId: deps.userId,
      scope,
      content: note,
      kind: 'fact',
    });
    if (!result.ok)
      throw new ToolArgError(
        result.refused === 'TOKENIZE_FAILED'
          ? 'the note could not be saved safely'
          : 'the note was refused (it may contain data that cannot be stored)'
      );
    return asData({ added: true, contactId: args.contactId });
  };
}
