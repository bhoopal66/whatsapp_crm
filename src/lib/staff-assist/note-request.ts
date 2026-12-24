/**
 * The body both note routes take (POST /api/assist/staff/run and
 * ./revise): which held note, and the note itself as its card shows it.
 */
import { ADD_NOTE_TOOL } from './note-card';
import { parseAddNoteArgs, type AddNoteArgs } from './tools/add-contact-note';
import { isUuid } from './tools/common';

export interface NoteRequest {
  pendingId: string;
  note: AddNoteArgs;
  /** Only ./revise needs it; the caller checks it. */
  nonce: unknown;
}

/** Null unless it names a held note and carries one that may be saved. */
export function parseNoteRequest(raw: unknown): NoteRequest | null {
  if (!raw || typeof raw !== 'object') return null;
  const { pendingId, tool, args, nonce } = raw as Record<string, unknown>;
  if (tool !== ADD_NOTE_TOOL || !isUuid(pendingId)) return null;
  const note = parseAddNoteArgs(args);
  return note && { pendingId, note, nonce };
}
