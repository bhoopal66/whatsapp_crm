/**
 * The note added to the draft prompt when the morning brief's walk-through
 * asks for a check-in on a chat gone quiet (bhoopal, 2026-12-18). The draft
 * still goes only into the composer; the agent sends it.
 */
export const FOLLOW_UP_PROMPT_NOTE =
  'The chat has been quiet for some days. Write a short, friendly check-in ' +
  'that picks up from the last topic discussed and invites the customer to ' +
  'continue. Do not repeat earlier messages, and do not promise anything new.';

/** Whether a draft request asks for that check-in. */
export function wantsFollowUp(body: unknown): boolean {
  return (
    !!body &&
    typeof body === 'object' &&
    (body as { follow_up?: unknown }).follow_up === true
  );
}
