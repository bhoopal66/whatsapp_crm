/**
 * Customer document reading (lib/doc-reading, migration 386): which of
 * the kinds the rules found a document's OCR text most likely is, and
 * how readable that text is. Advice to the reader only: it decides
 * whether a second reading (AI vision, then an enhanced copy) is worth
 * trying, and what the staff member is told. Nothing is filed from it.
 *
 * Not a safety check: no account switch, policy or ts_decision_log row.
 * Kind options are ordinals (`t1` … `tn`, described in `candidates`)
 * plus `none`; readability is one of three fixed labels. The state holds
 * masked, clipped text and field NAMES only, never their values or ids.
 *
 * Wording is literal by design. Changing any wording here means a new
 * DOC_READ_QS_VERSION.
 */
import { choice } from '@typesafe-ai/sdk';

export const DOC_READ_QS_VERSION = 'qs-doc-read-v1';

/** At most this many kinds are offered. */
export const DOC_READ_MAX_CANDIDATES = 5;

export const DOC_READ_NONE = 'none';

export const READABILITY = ['readable', 'partly', 'unreadable'] as const;
export type Readability = (typeof READABILITY)[number];

export function docTypeQuestion(n: number) {
  const options: Record<string, string> = {};
  for (let k = 1; k <= n; k++)
    options[`t${k}`] =
      `the kind of document described under \`t${k}\` in \`candidates\``;
  options[DOC_READ_NONE] =
    'none of the listed kinds, or the text is too poor to tell';
  return choice(
    '`document.text` is text read by OCR from a file a customer sent. `candidates` lists kinds of document it may be. Which kind of document is this?',
    options
  );
}

export function readabilityQuestion() {
  return choice(
    '`document.text` is text read by OCR from a document a customer sent. `document.found_fields` names the details a pattern search found in it and `document.missing_fields` the details it expected and did not find. Masked values such as [EMIRATES_ID] were removed on purpose and count as read. How readable is the text?',
    {
      readable: 'clear text: the document and its details can be read from it',
      partly:
        'some of it reads clearly, but parts are garbled, cut off or missing',
      unreadable:
        'mostly garbled, empty or noise: the document cannot be read from it',
    }
  );
}

export interface DocReadState {
  document: {
    text: string;
    found_fields: string[];
    missing_fields: string[];
  };
  candidates: Record<string, string>;
  // index signature so the object satisfies the SDK's JSON state type
  [key: string]: unknown;
}
