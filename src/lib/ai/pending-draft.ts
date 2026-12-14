// ============================================================
// Acting on a held AI draft: what the route
// (`api/ai/pending-draft/[conversationId]`) and the inbox banner agree
// on. Pure.
// ============================================================

import type { AiDraftSource } from './outcomes';

/** 409: the stored draft is not the one the person was shown. */
export const DRAFT_CHANGED = 'draft_changed';
/** 409: nothing is held any more (someone else sent or discarded it). */
export const DRAFT_GONE = 'draft_gone';
/** The send may have reached the customer; the draft is not restored. */
export const DRAFT_SEND_UNCONFIRMED = 'send_unconfirmed';
/** The send reached WhatsApp but its message row could not be saved. */
export const DRAFT_SENT_UNSAVED = 'db_error';

/**
 * The draft shown is the draft stored, by the time it was held. Two
 * spellings of one instant are the same: PostgREST and a realtime
 * payload may write a timestamptz differently.
 */
export function sameDraftTime(
  shown: string | null,
  stored: string | null
): boolean {
  if (shown === null || stored === null) return shown === stored;
  if (shown === stored) return true;
  const a = Date.parse(shown);
  return !Number.isNaN(a) && a === Date.parse(stored);
}

export interface DraftFields {
  ai_pending_draft: string | null;
  ai_pending_draft_at: string | null;
  /** 432: who wrote it; null reads as 'hold'. Read only, never written. */
  ai_pending_draft_source: AiDraftSource | null;
}

/** What the banner does with a refused send or discard. */
export type DraftFailure =
  /** The draft still stands: keep showing it. */
  | { kind: 'failed'; error: string | null }
  /** Sent or discarded by someone else: take it off the banner. */
  | { kind: 'gone'; error: string | null }
  /** Another draft is held now: show that one. */
  | { kind: 'changed'; draft: DraftFields }
  /** Never offer it again: it may be with the customer, or is. */
  | { kind: 'maybeSent' }
  | { kind: 'sentUnsaved' };

const text = (v: unknown): string | null =>
  typeof v === 'string' && v ? v : null;

export function draftFailure(status: number, body: unknown): DraftFailure {
  const b = (body && typeof body === 'object' ? body : {}) as Record<
    string,
    unknown
  >;
  if (b.code === DRAFT_SEND_UNCONFIRMED) return { kind: 'maybeSent' };
  if (b.code === DRAFT_SENT_UNSAVED) return { kind: 'sentUnsaved' };
  const held = text(b.ai_pending_draft);
  if (status === 409 && b.code === DRAFT_CHANGED && held) {
    return {
      kind: 'changed',
      draft: {
        ai_pending_draft: held,
        ai_pending_draft_at: text(b.ai_pending_draft_at),
        ai_pending_draft_source:
          b.ai_pending_draft_source === 'owner_wait' ||
          b.ai_pending_draft_source === 'hold'
            ? b.ai_pending_draft_source
            : null,
      },
    };
  }
  // The send core answers 409 too (a personal chat, say), with the draft
  // put back: only this code says it is gone.
  if (status === 409 && b.code === DRAFT_GONE) {
    return { kind: 'gone', error: text(b.error) };
  }
  return { kind: 'failed', error: text(b.error) };
}

/**
 * What a person typed into a held draft, and the text a send of unknown
 * outcome carried. The thread holds it, not the banner: the banner moves
 * between two slots (and is mounted anew) whenever the chat's attention
 * changes, which the send itself does.
 */
export interface DraftMemory {
  /** The edits in progress, by the draft they are of. */
  editing: Readonly<Record<string, string>>;
  /** By conversation. */
  unconfirmed: Readonly<Record<string, string>>;
}

export const NO_DRAFT_MEMORY: DraftMemory = { editing: {}, unconfirmed: {} };

export type DraftMemoryAction =
  | { type: 'edit'; key: string; text: string }
  | { type: 'editDone'; key: string }
  | { type: 'unconfirmed'; conv: string; text: string }
  | { type: 'confirmed'; conv: string };

export function draftMemoryReducer(
  m: DraftMemory,
  a: DraftMemoryAction
): DraftMemory {
  switch (a.type) {
    case 'edit':
      return { ...m, editing: { ...m.editing, [a.key]: a.text } };
    case 'editDone': {
      if (!(a.key in m.editing)) return m;
      const editing = { ...m.editing };
      delete editing[a.key];
      return { ...m, editing };
    }
    case 'unconfirmed':
      return a.text
        ? { ...m, unconfirmed: { ...m.unconfirmed, [a.conv]: a.text } }
        : m;
    case 'confirmed': {
      if (!(a.conv in m.unconfirmed)) return m;
      const unconfirmed = { ...m.unconfirmed };
      delete unconfirmed[a.conv];
      return { ...m, unconfirmed };
    }
    default: {
      const never: never = a;
      return never;
    }
  }
}
