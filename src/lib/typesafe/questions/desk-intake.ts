/**
 * Desk intake judgment (lib/desk judge runner, migration 367): what a
 * case-desk upload is, which bank it means, which document it is, whether
 * it is legible, complete, the one that was asked for or a re-scan, and
 * whether an info note needs a coordinator. Advice only: every answer is
 * a suggestion a person confirms; nothing is filed from it.
 *
 * Not a safety check: no account switch, policy or ts_decision_log row.
 * The model can only pick a label code offered (bank codes, checklist doc
 * keys), and every choice carries a no-match label (`not_case_related`,
 * `none_stated`, `other`, `unreadable`). No ids and no file bytes reach the
 * state: only masked, clipped text.
 *
 * Wording is literal by design. Changing any wording here means a new
 * DESK_INTAKE_QS_VERSION.
 */
import { choice, noul, score } from '@typesafe-ai/sdk';

export const DESK_INTAKE_QS_VERSION = 'qs-desk-intake-v1';

/** Earlier versions compared against a new file (J9a … J9c). */
export const DESK_INTAKE_MAX_PREVIOUS = 3;
export const DESK_INTAKE_PREVIOUS_IDS = ['J9a', 'J9b', 'J9c'] as const;

/** J1 labels. */
export const DESK_INTAKE_KINDS = [
  'new_case',
  'pending_doc',
  'info',
  'not_case_related',
] as const;

/** No-match labels; a code-given bank code or doc key never takes one. */
export const NO_BANK = 'none_stated';
export const DOC_OTHER = 'other';
export const DOC_UNREADABLE = 'unreadable';

/** J10b rubric labels, indexed by score (0 … 3). Stable ASCII: stored. */
export const URGENCY_LEVELS = ['low', 'medium', 'high', 'urgent'] as const;

export function kindQuestion() {
  return choice(
    '`upload` is one item a member of staff dropped on the case desk: its caption, the note they wrote and its file name. `document.pages` holds the text read from the file, page by page, when there is a file. What is this upload?',
    {
      new_case:
        'documents or details for a new bank application that has no case yet',
      pending_doc:
        'a document an existing case is waiting for, sent to complete that case',
      info: 'a message or update about an existing case, not a document it needs',
      not_case_related:
        'none of these: it has nothing to do with a bank application',
    }
  );
}

export function bankQuestion(codes: readonly string[]) {
  const options: Record<string, string> = {};
  for (const code of codes)
    options[code] = `the bank listed under \`${code}\` in \`banks\``;
  options[NO_BANK] =
    'no bank is named or meant, or it is not one of the banks listed';
  return choice(
    '`banks` lists banks by code, each with its name and the other names people use for it. Read the caption and note in `upload`. Which bank does the uploader mean?',
    options
  );
}

export function docTypeQuestion(keys: readonly string[]) {
  const options: Record<string, string> = {};
  for (const key of keys)
    options[key] = `the document listed under \`${key}\` in \`document_types\``;
  options[DOC_OTHER] = 'a readable document that is none of those listed';
  options[DOC_UNREADABLE] =
    'the text is too short, garbled or empty to tell what the document is';
  return choice(
    '`document_types` lists the documents this bank asks for, each with a one-line definition. `document.pages` holds the text read from the file. What document is this?',
    options
  );
}

export function slotQuestion() {
  return noul(
    '`requested_document` describes the document a case asked for. `document.pages` holds the text read from the file filed against it. Is this the document that was asked for?',
    {
      true: 'The file is the document described in `requested_document`.',
      false:
        'The file is a different document, or its text shows it is not the one asked for.',
    }
  );
}

export function legibleQuestion() {
  return noul(
    '`document.pages` holds the text read from each page of the file and `document.page_count` its number of pages. Is every page legible?',
    {
      true: 'Every page gives readable text.',
      false:
        'At least one page is blank, garbled or too poor to read, or pages counted in `document.page_count` gave no text.',
    }
  );
}

export function completeQuestion() {
  return noul(
    '`document.pages` holds the text read from each page of the file and `document.page_count` its number of pages. Is the document complete?',
    {
      true: 'No pages or sections appear to be missing.',
      false:
        'The text shows missing pages or sections, for example a page 2 of 3 with no page 3, or a form that stops part way.',
    }
  );
}

export function sameAsQuestion(id: string) {
  return noul(
    `\`previous.${id}\` is the text of a document already on the case. \`document.pages\` holds the text read from the new file. Is this the same document as that one, re-scanned?`,
    {
      true: 'Both are the same document (same holder, same numbers and dates), scanned or photographed again.',
      false:
        'They are different documents, or a newer issue of the document with different details.',
    }
  );
}

export function needsActionQuestion() {
  return noul(
    '`info.note` is a message staff dropped on the case desk about a case at stage `info.stage`. Does this need coordinator action?',
    {
      true: 'Someone has to do something: answer, chase, correct or decide.',
      false: 'It is for the record only; nothing has to be done.',
    }
  );
}

export function urgencyQuestion() {
  return score(
    '`info.note` is a message staff dropped on the case desk about a case at stage `info.stage`. How urgent is it?',
    [
      'Low: it can wait for the next routine review.',
      'Medium: it should be handled today.',
      'High: it should be handled within the hour.',
      'Urgent: it needs handling now, for example a bank deadline or a customer about to drop out.',
    ]
  );
}

export interface DeskIntakeState {
  upload: { caption: string; note: string; file_name: string };
  document?: { page_count: number; pages: string[] };
  banks?: Record<string, { name: string; aliases: string[] }>;
  document_types?: Record<string, string>;
  requested_document?: { key: string; definition: string };
  previous?: Record<string, { label: string; text: string }>;
  info?: { note: string; stage: string };
  // index signature so the object satisfies the SDK's JSON state type
  [key: string]: unknown;
}
