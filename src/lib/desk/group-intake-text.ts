/**
 * The words of the desk's reply to a file posted in a linked WhatsApp
 * group (migration 355), and the reason words the group wall shows staff.
 * Pure, and plain English only: a reply goes into a WhatsApp group whose
 * members read it as a message, not as a screen in their own language.
 * Codes stay in the database (`detail`); the group reads a generic
 * sentence (`groupReplyText`), never a reason.
 */
import type { KnownQueueReason } from './intake-form';

/** Why a file waits in a sorting queue (220/289's queue_reason). */
export const QUEUE_REASON_TEXT: Readonly<Record<KnownQueueReason, string>> = {
  NO_KIND: 'the caption does not say what the file is',
  NO_CASE:
    'the caption does not name a case, or the new case details are incomplete',
  NO_CONTACT: 'the new case has no customer contact yet',
  NO_FILE: 'a pending document needs a file',
  CASE_NOT_FOUND: 'no open case matches that number or code',
  BANK_MISMATCH: 'that case is at a different bank',
  CASE_EXISTS_NAME_MISMATCH:
    'that licence is on file under another company name',
  COMPANY_RESTRICTED: 'this company or customer is with a colleague',
};

/** Why the desk refused the file outright (a DESK_REFUSALS hint). */
export const REFUSAL_TEXT: Readonly<Record<string, string>> = {
  NOT_ALLOWED: 'your login cannot upload to the case desk',
  FILE_INVALID: 'the file is not a readable PDF, JPEG or PNG',
  INVALID: 'the caption could not be read',
  BANK_UNKNOWN: 'the bank in the caption is not known',
  CASE_CLOSED: 'that case is closed',
  CASE_NOT_FOUND: 'no open case matches that number or code',
  COMPANY_RESTRICTED: 'this company or customer is with a colleague',
};

const FALLBACK = 'it could not be filed automatically';

export function queueReasonText(reason: string | null): string {
  return (
    (reason !== null &&
      (QUEUE_REASON_TEXT as Record<string, string>)[reason]) ||
    FALLBACK
  );
}

export function refusalText(code: string | null): string {
  return (code !== null && REFUSAL_TEXT[code]) || FALLBACK;
}

/**
 * What a group is told of its file: one of three generic outcomes, and
 * nothing else. A linked group's members include the partner bank's
 * coordinators, so a reply never carries a case number, a bank, a company
 * or a reason (BANK_MISMATCH alone would tell one bank about another's
 * case); staff read the detail on the wall.
 */
export type GroupReply =
  { kind: 'filed' } | { kind: 'queued' } | { kind: 'not_filed' };

/** The reply sentence for one outcome. */
export function groupReplyText(reply: GroupReply): string {
  switch (reply.kind) {
    case 'filed':
      return 'Received - filed.';
    case 'queued':
      return 'Received - sent for sorting.';
    case 'not_filed':
      return 'Received - could not be filed; our team will check.';
    default: {
      const unknown: never = reply;
      throw new Error(`Unknown reply: ${String(unknown)}`);
    }
  }
}
