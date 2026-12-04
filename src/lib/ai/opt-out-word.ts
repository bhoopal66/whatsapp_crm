/**
 * The opt-out words. A customer turn that is only one of these asks not
 * to be messaged again, in so many words that no model has to judge it.
 * A request in free text ("please stop messaging me") is TypeSafe
 * triage's (063) to read; this is the floor under it, so the bot's chat
 * goes to a person and the contact is stamped whether or not TypeSafe is
 * on, and whatever the model wrote (`auto-reply.ts`, `simulate.ts`).
 *
 * The vocabulary deal-room groups already take as an opt-out
 * (`deal-rooms/webhook.ts`): keep the two lists alike.
 */
const WORDS = ['stop', 'unsubscribe', 'إلغاء', 'الغاء', 'ايقاف', 'إيقاف'];

/**
 * Case- and diacritic-insensitive: NFKD splits a hamza seat (إ → ا +
 * mark) into marks, which are dropped with the harakat and the tatweel.
 */
function fold(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\p{M}ـ]/gu, '')
    .toLowerCase();
}

const FOLDED = new Set(WORDS.map(fold));

/**
 * The opt-out word a customer turn consists of, as they wrote it, or
 * null. A turn can be a burst of messages joined by line breaks
 * (`burstTurn`), so one line that is only the word is enough ("ok",
 * then "STOP"). Punctuation and spaces around the word are ignored
 * ("Stop.", "STOP!!"). A word inside a sentence is not one ("stop
 * sending the form twice"): that is a sentence for a reader.
 */
export function optOutWordOf(turn: string): string | null {
  for (const line of turn.split(/\r?\n/)) {
    const word = line.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (word && FOLDED.has(fold(word))) return word;
  }
  return null;
}
