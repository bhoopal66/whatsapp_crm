/**
 * `add_contact_note`, the staff assistant's only WRITE: a note on a
 * customer, in the notes staff write themselves (`contact_notes`: the
 * customer page's timeline and the Notes beside a chat).
 *
 *   1. `prepareNote` checks what the model asked for and looks the
 *      customer up as the person (RLS, active workspace) BEFORE anything
 *      is held, so a card always names a real customer.
 *   2. The guard holds it for the person (`../hold-notes.ts`).
 *   3. `addContactNoteTool` runs only once the person pressed Save
 *      (POST /api/assist/staff/run): an insert on their own client, as
 *      the customer page does, so the database decides whether they may.
 *
 * What is held is the customer and the note's fingerprint, never its
 * text: `assist_pending_actions` is never deleted or changed (120), so a
 * copy there would outlive the note and an erased customer. The text
 * travels with the card, and a changed one no longer matches.
 */
import { echoesRedaction } from '@/lib/ai/redact-input';
import { sha256Hex } from '@/lib/assist/canonical';
import type { ToolHandler } from '@/lib/assist/router';

import { NOTE_MAX_CHARS, type NoteCard } from '../note-card';
import {
  argObject,
  assertCaller,
  isUuid,
  onlyKeys,
  ToolArgError,
  type ReadToolDeps,
} from './common';

export interface AddNoteArgs {
  contactId: string;
  note: string;
}

/** Strict: exactly these two keys, the note as it will be stored. */
export function parseAddNoteArgs(raw: unknown): AddNoteArgs | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (Object.keys(raw).length !== 2) return null;
  const { contactId, note } = raw as Record<string, unknown>;
  if (!isUuid(contactId) || typeof note !== 'string') return null;
  if (note === '' || note !== note.trim() || note.length > NOTE_MAX_CHARS)
    return null;
  return { contactId, note };
}

/** What a confirmation is bound to, and all the safety log keeps. */
export function heldNoteArgs(args: AddNoteArgs): {
  contactId: string;
  noteHash: string;
} {
  return { contactId: args.contactId, noteHash: sha256Hex(args.note) };
}

interface CustomerRow {
  id: string;
  account_id: string;
  name: string | null;
  phone: string | null;
}

/** The customer as the person's own client shows them, or null. */
async function loadCustomer(
  deps: ReadToolDeps,
  contactId: string
): Promise<CustomerRow | null> {
  const { data, error } = await deps.rls
    .from('contacts')
    .select('id, account_id, name, phone')
    .eq('id', contactId)
    .maybeSingle();
  if (error) throw new Error(`contacts: ${error.code}`);
  const row = data as CustomerRow | null;
  return row && row.account_id === deps.accountId ? row : null;
}

/** A proposal that may be held. */
export interface CheckedNote {
  args: AddNoteArgs;
  customer: NoteCard['customer'];
  masked: boolean;
}

/**
 * The model's proposal, checked. Throws a ToolArgError the model may read.
 * `restore` puts the person's own phone number or e-mail back where the
 * model only saw a mask (`restoreOwnValues`).
 */
export async function prepareNote(
  deps: ReadToolDeps,
  rawArgs: unknown,
  restore: (note: string) => string = (n) => n
): Promise<CheckedNote> {
  const args = argObject(rawArgs);
  onlyKeys(args, ['contactId', 'note']);
  if (!isUuid(args.contactId))
    throw new ToolArgError('contactId must be a contact id');
  const note = typeof args.note === 'string' ? restore(args.note).trim() : '';
  if (note.length < 1 || note.length > NOTE_MAX_CHARS)
    throw new ToolArgError(`note must be 1-${NOTE_MAX_CHARS} characters`);
  const row = await loadCustomer(deps, args.contactId);
  if (!row) throw new ToolArgError('contact not found');
  const digits = (row.phone ?? '').replace(/\D/g, '');
  return {
    args: { contactId: row.id, note },
    customer: {
      name: row.name?.trim() || null,
      phoneEnding: digits.length >= 4 ? digits.slice(-4) : null,
    },
    masked: echoesRedaction(note),
  };
}

/**
 * Postgres or PostgREST answered with a code of its own: nothing was
 * written. Without one (the answer was lost, a proxy's error page) or when
 * the database connection broke (class 08, PGRST001), the row may be there
 * all the same.
 */
const nothingWritten = (code: string | undefined): boolean =>
  /^(?:(?!08)(?=.*\d)[0-9A-Z]{5}|PGRST(?!001)\d{3})$/.test(code ?? '');

/**
 * Saves the note the person confirmed. `confirmedNote` is the text their
 * Save sent, given by the run route only: in the question's own loop
 * there is none, so nothing could be saved there even if the guard let a
 * call through.
 */
export function addContactNoteTool(
  deps: ReadToolDeps,
  confirmedNote?: string
): ToolHandler {
  return async (rawArgs, ctx) => {
    assertCaller(ctx, deps);
    const args = argObject(rawArgs);
    if (
      confirmedNote === undefined ||
      !isUuid(args.contactId) ||
      args.noteHash !== sha256Hex(confirmedNote)
    )
      throw new ToolArgError('refused');
    // The customer may have moved out of their sight since the card.
    const row = await loadCustomer(deps, args.contactId);
    if (!row) throw new ToolArgError('not_found');
    const { data, error } = await deps.rls
      .from('contact_notes')
      .insert({
        contact_id: row.id,
        account_id: deps.accountId,
        user_id: deps.userId,
        note_text: confirmedNote,
      })
      .select('id')
      .single();
    if (error?.code === '42501') throw new ToolArgError('refused');
    if (error && nothingWritten(error.code))
      throw new Error(`contact_notes: ${error.code}`);
    if (error || !data) throw new ToolArgError('unsure');
    return { noteId: (data as { id: string }).id };
  };
}
