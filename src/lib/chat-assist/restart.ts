/**
 * "Reply or restart" in the inbox Assistant: read where a chat stands,
 * then suggest the message that moves it on. Pure, so every rule is
 * tested; the route makes the one model call.
 *
 *   waiting  the customer wrote last and nobody answered: draft the
 *            answer (the composer's own draft prompt);
 *   quiet    we wrote last and the customer has not replied for
 *            RESTART_QUIET_HOURS or more: draft a short message that
 *            picks the conversation up again;
 *   active   we wrote last, recently: no model call (a follow-up now
 *            reads as pushy) unless the person asks for one anyway;
 *   empty    nothing to read.
 *
 * Nothing here sends: the text goes to the reply box, as every draft.
 */
import type { DraftMessageRow } from '@/lib/ai/draft-prompt';

export const RESTART_QUIET_HOURS = 48;

export type ChatPulse =
  | { state: 'empty' }
  | { state: 'waiting'; sinceMs: number }
  | { state: 'quiet' | 'active'; sinceMs: number; customerEverWrote: boolean };

/** Our side: an agent, the AI bot, a flow, a template or a broadcast. */
const ours = (sender: string) => sender !== 'customer';
/** A send WhatsApp refused never reached the customer. */
const delivered = (r: DraftMessageRow) => r.status !== 'failed';

export function chatPulse(
  rows: readonly DraftMessageRow[],
  now: number
): ChatPulse {
  const shown = rows
    .filter((r) => delivered(r) && !Number.isNaN(Date.parse(r.created_at)))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const last = shown.at(-1);
  if (!last) return { state: 'empty' };
  const sinceMs = Math.max(0, now - Date.parse(last.created_at));
  if (!ours(last.sender_type)) return { state: 'waiting', sinceMs };
  const customerEverWrote = shown.some((r) => !ours(r.sender_type));
  return {
    state: sinceMs >= RESTART_QUIET_HOURS * 3_600_000 ? 'quiet' : 'active',
    sinceMs,
    customerEverWrote,
  };
}

/** Whole days, for the panel and the prompt ("quiet for 5 days"). */
export const quietDays = (ms: number) =>
  Math.max(1, Math.floor(ms / 86_400_000));

/**
 * What the draft prompt is told when the chat went quiet: the job is to
 * restart the dialogue, not to answer a question nobody asked.
 */
export function restartPromptNote(pulse: ChatPulse): string | null {
  if (pulse.state !== 'quiet' && pulse.state !== 'active') return null;
  const days = quietDays(pulse.sinceMs);
  return [
    pulse.customerEverWrote
      ? `The conversation has gone quiet: the business wrote last, and the customer has not replied for ${pulse.state === 'quiet' ? `${days} day(s)` : 'a few hours'}.`
      : 'The customer has never replied to the business in this chat.',
    'Write ONE short WhatsApp message from the business that restarts the dialogue: pick up what was last discussed or is still pending (a document, a decision, a next step), and end with one easy question or a clear next step.',
    'Be warm and brief (two or three sentences). No pressure, no guilt ("just checking again"), no invented offers, prices, deadlines or promises, and do not repeat the last message.',
    'If the conversation shows the customer said no, stopped, or asked not to be contacted, write nothing but the single word SKIP.',
  ].join(' ');
}

/**
 * Whether the route calls the model, and with which extra instruction:
 * the plain draft prompt when the customer is waiting; the restart note
 * when the chat went quiet, or was active and the person asked anyway.
 */
export function restartPlan(
  pulse: ChatPulse,
  force: boolean
): { call: false } | { call: true; note: string | null } {
  if (pulse.state === 'empty') return { call: false };
  if (pulse.state === 'waiting') return { call: true, note: null };
  if (pulse.state === 'active' && !force) return { call: false };
  return { call: true, note: restartPromptNote(pulse) };
}

/** The model's answer to a restart prompt, or null when it declined. */
export function restartDraft(modelText: string): string | null {
  const text = modelText.trim();
  if (!text || /^skip\.?$/i.test(text)) return null;
  return text;
}
