/**
 * Reasons this module itself writes into `wa_close_error` / `wa_create_error`
 * and reads back on the screen, so they can be said in the reader's language.
 * Client-safe: no imports. The stored text is English and never holds a phone
 * number (it also goes out in webhooks).
 */

/** A close that could not take everyone out: the group stays as it is. */
export class SubmissionGroupCloseIncompleteError extends Error {
  constructor(readonly remaining: number) {
    super(closeRemainingText(remaining));
    this.name = 'SubmissionGroupCloseIncompleteError';
  }
}

export function closeRemainingText(remaining: number): string {
  return `${remaining} ${remaining === 1 ? 'person' : 'people'} could not be removed from the WhatsApp group`;
}

const REMAINING_RE =
  /^(\d+) (?:person|people) could not be removed from the WhatsApp group$/;

/** How many people a stored close error says are still in the group; null when it says something else. */
export function closeRemaining(error: string | null): number | null {
  const m = error ? REMAINING_RE.exec(error) : null;
  return m ? Number(m[1]) : null;
}

/**
 * 457: when the number can make its next group, read from a create that waits
 * for its number's pace (pacing.ts `waitingForPaceText`, alone or after an
 * unconfirmed count); null when the stored reason says something else. Such a
 * create has not failed: the cron makes it by itself.
 */
const PACE_WAIT_RE =
  /(?:^|: )Waiting for this number: it can make its next group at (\S+)$/;

export function paceWaitUntil(error: string | null): Date | null {
  const m = error ? PACE_WAIT_RE.exec(error) : null;
  if (!m) return null;
  const at = new Date(m[1]);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** How `wa_create_error` starts once the attempts are used up (service.ts); one word, for the filter. */
export const CREATE_STOPPED = 'Stopped';

/** What a create waiting for its disconnected number stores, alone or after an unconfirmed count. */
export const NUMBER_DOWN_TEXT = 'the WhatsApp number is disconnected';

/**
 * That, or Whapi's own words for it ("need channel authorization for create
 * group"), stored when the phone was gone and the CRM did not know yet.
 */
const NUMBER_DOWN_RE =
  /(?:^|: )(?:the WhatsApp number is disconnected$|need channel authorization\b)/;

/** Whether a stored reason, or a gateway's answer, says that the number's phone is not linked. */
export function numberDownWait(error: string | null): boolean {
  return error !== null && NUMBER_DOWN_RE.test(error);
}

/**
 * Whether the stored reason is a wait for the number, not a failure: for its
 * pace, or to be linked again. The cron makes such a group by itself; one that
 * is stopped is left to a person, whatever its last attempt met.
 */
export function createWaits(error: string | null): boolean {
  if (error?.startsWith(CREATE_STOPPED)) return false;
  return paceWaitUntil(error) !== null || numberDownWait(error);
}

/** Why a waiting create is not attempted: the customer may not be added. */
const CREATE_REFUSED = {
  optedOut: 'the customer opted out of messages',
  doNotContact: 'the customer is marked do not contact',
  noNumber: 'the customer has no phone number',
} as const;

export type CreateRefusedKey = keyof typeof CREATE_REFUSED;

/** What a create refused by the consent check stores, alone or after an unconfirmed count. */
export function createRefusedText(
  reason: 'opted_out' | 'do_not_contact' | undefined
): string {
  switch (reason) {
    case 'opted_out':
      return CREATE_REFUSED.optedOut;
    case 'do_not_contact':
      return CREATE_REFUSED.doNotContact;
    case undefined:
      return CREATE_REFUSED.noNumber;
  }
}

/** The consent reason a stored create error gives; null when it says something else. */
export function createRefused(error: string | null): CreateRefusedKey | null {
  if (!error) return null;
  for (const [key, text] of Object.entries(CREATE_REFUSED))
    if (error === text || error.endsWith(`: ${text}`))
      return key as CreateRefusedKey;
  return null;
}
