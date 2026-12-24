/**
 * The one change the staff assistant can propose: a note on a customer.
 * Shared by the server, which holds the note, and the panel, which shows
 * it and sends the person's Save, so both agree on its shape and limit.
 * No I/O and no server import.
 */
export const ADD_NOTE_TOOL = 'add_contact_note';

/** The longest note it proposes, and the longest a person saves from it. */
export const NOTE_MAX_CHARS = 1_000;

/** What became of a prepared note, as far as the person's screen can tell. */
export const NOTE_FATES = ['saved', 'unsure', 'not_saved'] as const;
export type NoteFate = (typeof NOTE_FATES)[number];

/**
 * A note an earlier answer prepared, sent along with the next question.
 * The model cannot see what the person did with it, so without this "did
 * you add it?" or "make that Monday" has nothing to go by. Sent whole:
 * the server masks numbers and addresses before the AI reads it, and half
 * a number is not recognised.
 */
export interface EarlierNote {
  fate: NoteFate;
  /** Left out (null) when it has none, or a very long one. */
  customer: string | null;
  note: string;
}
export const EARLIER_NAME_MAX_CHARS = 200;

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
