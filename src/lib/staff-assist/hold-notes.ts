/**
 * Between the staff assistant's loop and its guarded router: a note the
 * model proposes is checked, its customer looked up, and then held for
 * the person. Every other call goes to the router as it is.
 *
 * A proposal that cannot be right (an unknown customer, an empty text)
 * becomes an error the model reads: nothing is held and no card is made.
 * The model learns only that the note waits: not the pending id's nonce,
 * and no way to confirm. Its own `pendingId` is never passed on.
 */
import { ConfirmationGate } from '@/lib/assist/confirm';
import type { ModelToolRouter } from '@/lib/assist/router';
import type { ChatAssistRouter } from '@/lib/chat-assist/router';
import { redactSpans } from '@/lib/memory/redact';

import { ADD_NOTE_TOOL, type NoteCard } from './note-card';
import { heldNoteArgs, prepareNote } from './tools/add-contact-note';
import { ToolArgError, type ReadToolDeps } from './tools/common';

/** Notes held in one question. The database allows a person five open. */
export const MAX_NOTES_PER_QUESTION = 3;

/**
 * A phone number or e-mail the person typed is masked before the model
 * reads it, so a note they asked for comes back with the mask in its
 * place ("call him on [PHONE:567]"). This puts their own value back; it
 * goes to their screen, never to the provider. Only where it is certain:
 * the mask stands for one value in the person's own messages, and nothing
 * else (`others`: what a lookup returned or the assistant wrote) holds it
 * for another one, which could be a customer's. IDs, cards, IBANs,
 * accounts, passports and codes stay masked, as in `redactOwnText`.
 */
export function restoreOwnValues(
  note: string,
  own: readonly string[],
  others: readonly string[]
): string {
  const values = new Map<string, string | null>();
  for (const text of own) {
    const r = redactSpans(text);
    if (!r.ok) continue;
    for (const p of r.pieces) {
      if (typeof p === 'string') continue;
      if (p.type !== 'PHONE' && p.type !== 'EMAIL') continue;
      const had = values.get(p.token);
      values.set(
        p.token,
        had === undefined || had === p.original ? p.original : null
      );
    }
  }
  let out = note;
  for (const [token, original] of values) {
    if (original === null || !out.includes(token)) continue;
    if (others.some((t) => masksAnother(t, token, original))) continue;
    out = out.split(token).join(original);
  }
  return out;
}

/**
 * Whether the model read `token` in this text for anything but `original`:
 * another value masked on its way to the provider (lookups return a
 * customer's name as it is, and a name can be an e-mail address), or a
 * mask already in the text, whose value nobody knows.
 */
function masksAnother(text: string, token: string, original: string): boolean {
  const r = redactSpans(text);
  if (!r.ok) return true;
  return r.pieces.some((p) =>
    typeof p === 'string'
      ? p.includes(token)
      : p.token === token && p.original !== original
  );
}

export interface NoteHolder {
  /** What the agent loop calls. */
  router: ModelToolRouter;
  /** The notes held so far, for the person's screen. */
  cards: NoteCard[];
  /** Give up the held notes of a run whose cards nobody will see. */
  release(): Promise<void>;
}

export function holdNotes(
  assist: ChatAssistRouter,
  deps: ReadToolDeps,
  said: {
    /** The person's own messages, earlier ones included. */
    own: readonly string[];
    /** The assistant's earlier answers. */
    assistant: readonly string[];
  }
): NoteHolder {
  const cards: NoteCard[] = [];
  const others = [...said.assistant];

  const router: ModelToolRouter = {
    async execute(ctx, call) {
      if (call.tool !== ADD_NOTE_TOOL) {
        const res = await assist.router.execute(ctx, call);
        if (res.status === 'ok') others.push(JSON.stringify(res.result) ?? '');
        return res;
      }
      let prepared;
      try {
        prepared = await prepareNote(deps, call.args, (note) =>
          restoreOwnValues(note, said.own, others)
        );
      } catch (err) {
        if (err instanceof ToolArgError)
          return { status: 'error', message: err.message };
        console.error(
          `[staff-assist ${ADD_NOTE_TOOL}] lookup failed:`,
          err instanceof Error ? err.message : typeof err
        );
        return { status: 'error', message: 'lookup failed' };
      }
      const { args, customer, masked } = prepared;
      // Asked for twice, shown once.
      const same = cards.find(
        (c) => c.contactId === args.contactId && c.note === args.note
      );
      if (same)
        return { status: 'needs_confirmation', pendingId: same.pendingId };
      if (cards.length >= MAX_NOTES_PER_QUESTION)
        return {
          status: 'error',
          message: `at most ${MAX_NOTES_PER_QUESTION} notes per question`,
        };
      const res = await assist.router.execute(ctx, {
        tool: ADD_NOTE_TOOL,
        args: heldNoteArgs(args),
      });
      if (res.status === 'ok')
        throw new Error('staff assist: a WRITE ran without confirmation');
      if (res.status === 'denied' && res.reason === 'PENDING_CAP')
        return {
          status: 'error',
          message:
            'the person already has 5 suggestions waiting; they save or drop those first, or wait 5 minutes until they lapse',
        };
      if (res.status !== 'needs_confirmation') return res;
      const nonce = assist.nonces.get(res.pendingId);
      // Without it the person could never save the note.
      if (!nonce) return { status: 'denied', reason: 'NOTIFY_FAILED' };
      cards.push({
        pendingId: res.pendingId,
        nonce,
        contactId: args.contactId,
        note: args.note,
        customer,
        masked,
      });
      return res;
    },
  };

  return {
    router,
    cards,
    async release() {
      const gate = new ConfirmationGate(deps.admin);
      await Promise.all(
        cards.map((c) =>
          // Best effort: one that stays open expires after five minutes.
          gate.cancelPending(c.pendingId, 'RUN_FAILED').catch(() => false)
        )
      );
    },
  };
}
