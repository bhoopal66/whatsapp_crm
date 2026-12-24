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
/** How many of a customer's own notes are looked through. */
export const CUSTOMER_NOTES_READ = 50;
const CUSTOMER_NOTE_CHARS = 600;

export interface CustomerNoteRow {
  note_text: string;
  created_at: string;
}

/**
 * The notes staff wrote on the customer's page, those that hold a word of
 * the query first, then the newest. The others follow rather than being
 * left out: a question such as "what did we note about her?" has no word
 * to match.
 */
export function rankCustomerNotes(
  newestFirst: readonly CustomerNoteRow[],
  query: string
): CustomerNoteRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = (n: CustomerNoteRow) => {
    const text = n.note_text.toLowerCase();
    return words.filter((w) => text.includes(w)).length;
  };
  return newestFirst
    .map((note) => ({ note, hits: hits(note) }))
    .sort((a, b) => b.hits - a.hits)
    .map((x) => x.note);
}

/** Masked, then clipped; a cut one ends in "…", so it is not read as whole. */
function customerNoteText(raw: string): string | null {
  const chars = [...(cleanText(raw, Infinity) ?? '')];
  if (chars.length === 0) return null;
  return chars.length > CUSTOMER_NOTE_CHARS
    ? `${chars.slice(0, CUSTOMER_NOTE_CHARS).join('')}…`
    : chars.join('');
}

/**
 * What staff wrote down about ONE customer. The contact is loaded with
 * the caller's RLS client in their ACTIVE account first
 * (`loadContactScope`), then two stores are read:
 *
 *   customerNotes  the notes on the customer's page and beside the chat
 *                  (`contact_notes`), through the same RLS client. Also
 *                  where `add_contact_note` saves.
 *   notes          facts kept in CRM memory (already redacted when
 *                  stored), read the way the customer page's Memory panel
 *                  searches them (POST /api/contacts/[id]/memory/search):
 *                  `memory_recall_candidates` with the caller as the
 *                  actor applies `memory_can_read`.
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

    const [own, items] = await Promise.all([
      deps.rls
        .from('contact_notes')
        .select('note_text, created_at')
        .eq('contact_id', scope.id)
        .eq('account_id', deps.accountId)
        .order('created_at', { ascending: false })
        .limit(CUSTOMER_NOTES_READ),
      memoryStore().recall(deps.userId, deps.accountId, query, limit, [scope]),
    ]);
    if (own.error) throw new Error(`contact_notes: ${own.error.code}`);
    const written = rankCustomerNotes(
      (own.data ?? []) as CustomerNoteRow[],
      query
    );
    return asData({
      customerNotes: written.slice(0, limit).map((n) => ({
        text: customerNoteText(n.note_text),
        at: n.created_at,
      })),
      moreCustomerNotes: written.length > limit,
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
