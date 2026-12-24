/**
 * The one change the staff assistant can propose: a note on a customer.
 * Shared by the server, which holds the note, and the panel, which shows
 * it and sends the person's Save, so both agree on its shape and limit.
 * No I/O and no server import.
 */
export const ADD_NOTE_TOOL = 'add_contact_note';

/** The longest note it proposes, and the longest a person saves from it. */
export const NOTE_MAX_CHARS = 1_000;

/** A proposed note as the person sees it. Nothing is saved yet. */
export interface NoteCard {
  pendingId: string;
  /** For the person's own Save / Don't save click. No model sees it. */
  nonce: string;
  contactId: string;
  /** Exactly the text that would be saved. */
  note: string;
  /** As the database has them, never as the model named them. */
  customer: { name: string | null; phoneEnding: string | null };
  /** The text still holds a mask ([EID]) where the AI was shown none. */
  masked: boolean;
}
