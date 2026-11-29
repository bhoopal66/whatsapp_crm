/**
 * Every question the desk asks Jev (spec v2 section 7, J1-J10), in one
 * versioned file. Wording is literal by design: thresholds and the
 * weekly precision are only valid for the exact words asked, so ANY
 * change to a string here means a new JUDGE_QS_VERSION (questions.test.ts
 * pins a hash of the wording to the version and fails until both move).
 * A new version starts a fresh evaluation: 247's band state and
 * precision are keyed by it.
 *
 * Every choice offers a no-match option, and every option the model may
 * pick is one the code offered: a bank code from the workspace's list, a
 * doc key from a checklist, a case ordinal (`c1 … cN`), a marker of a
 * span the code found (`L1`, `E1`, `N1`). No id, company name of a
 * candidate case beyond J5's one legal name, or person's name is ever a
 * question's text.
 */
import type { JudgeQuestion } from './port';

export const JUDGE_QS_VERSION = 'qs-desk-judge-v1';

export const KIND_OPTIONS = [
  'new_case',
  'pending_doc',
  'info',
  'not_case_related',
] as const;
export type KindOption = (typeof KIND_OPTIONS)[number];

export const NO_BANK = 'none_stated';
export const DOC_OTHER = 'other';
export const DOC_UNREADABLE = 'unreadable';
export const NONE = 'none';

/** Candidate cases offered in one request (as desk-case: 6). */
export const MAX_CASES = 6;
/** Candidate spans offered per field (J8). */
export const MAX_SPANS = 6;
/** Banks offered (the API takes 255 options; the desk has far fewer). */
export const MAX_BANKS = 60;
/** Checklist entries offered (J3). */
export const MAX_DOCS = 80;
/** Earlier versions compared (J9). */
export const MAX_VERSIONS = 2;

export const QUESTION_IDS = [
  'j1_kind',
  'j2_bank',
  'j3_doc_type',
  'j4_case',
  'j5_same_entity',
  'j6_asked_for',
  'j7_legible',
  'j7_complete',
  'j8_licence_no',
  'j8_expiry',
  'j8_legal_name',
  'j9_rescan',
  'j10_action',
  'j10_urgency',
] as const;
export type QuestionId = (typeof QUESTION_IDS)[number];

const UPLOAD =
  '`upload` is one file a member of staff uploaded to the case desk: its file name, the note they typed, and the text of its first page when the file has a text layer (identity numbers, account numbers and dates of birth are masked).';

export function kindQuestion(): JudgeQuestion {
  return {
    type: 'choice',
    instructions: `${UPLOAD} What is this upload?`,
    options: {
      new_case:
        'the first documents of a new bank application for a company (a new case)',
      pending_doc: 'a document an existing bank application was waiting for',
      info: 'not a document for the bank: a note or update about an application that a coordinator should read',
      not_case_related:
        'none of these: unrelated to any bank application, or cannot tell',
    },
  };
}

export function bankQuestion(
  banks: readonly { code: string; name: string }[]
): JudgeQuestion {
  const options: Record<string, string> = {};
  for (const b of banks.slice(0, MAX_BANKS))
    options[b.code] = `the bank ${b.name} (code ${b.code})`;
  options[NO_BANK] =
    'no bank is stated or clearly meant, or more than one bank is';
  return {
    type: 'choice',
    instructions: `${UPLOAD} Which bank does the person who uploaded it mean? Use the note and the file name first; a bank named only inside the document text counts only when nothing else names one.`,
    options,
  };
}

export function docTypeQuestion(
  docs: readonly { docKey: string; label: string }[]
): JudgeQuestion {
  const options: Record<string, string> = {};
  for (const d of docs.slice(0, MAX_DOCS)) options[d.docKey] = d.label;
  options[DOC_OTHER] = 'a document that is none of the listed ones';
  options[DOC_UNREADABLE] =
    'cannot tell: there is no readable text and the file name and note do not say';
  return {
    type: 'choice',
    instructions: `${UPLOAD} Which document from the checklist is this file?`,
    options,
  };
}

export function caseQuestion(n: number): JudgeQuestion {
  const options: Record<string, string> = {};
  for (let k = 1; k <= Math.min(n, MAX_CASES); k++)
    options[`c${k}`] = `the application listed as c${k} in \`cases\``;
  options[NONE] =
    'cannot tell: it could belong to more than one of them, or to none';
  return {
    type: 'choice',
    instructions: `${UPLOAD} \`cases\` lists open bank applications it may belong to, each with its bank, product and the checklist documents it still needs. Which single application is this upload for?`,
    options,
  };
}

export function sameEntityQuestion(): JudgeQuestion {
  return {
    type: 'noul',
    instructions: `${UPLOAD} \`customer\` is the legal name of the company the application is for. Does the company named in the document refer to the same legal entity as \`customer\` (allowing for abbreviations, "L.L.C." versus "LLC" and Arabic versus English spelling), rather than a different company?`,
  };
}

export function askedForQuestion(): JudgeQuestion {
  return {
    type: 'noul',
    instructions: `${UPLOAD} \`requested\` describes the document the application asked for. Is this file that document?`,
  };
}

export function legibleQuestion(): JudgeQuestion {
  return {
    type: 'noul',
    instructions: `${UPLOAD} Judging from the first page's text, is every part of the page legible, with no garbled, cut-off or missing text?`,
  };
}

export function completeQuestion(): JudgeQuestion {
  return {
    type: 'noul',
    instructions: `${UPLOAD} Does the document look complete (not a single page of a longer document, no missing sections it refers to)?`,
  };
}

export type SpanField = 'licence_no' | 'expiry' | 'legal_name';

const SPAN_ASK: Record<SpanField, string> = {
  licence_no: 'the trade licence number',
  expiry: "the licence's expiry date",
  legal_name: "the company's legal name (not a trade name or a person)",
};

export function spanQuestion(field: SpanField, keys: string[]): JudgeQuestion {
  const options: Record<string, string> = {};
  for (const k of keys.slice(0, MAX_SPANS))
    options[k] = `the value marked [[${k}]] in \`upload\``;
  options[NONE] = 'none of the marked values is it';
  return {
    type: 'choice',
    instructions: `${UPLOAD} Some values in its text were replaced by markers like [[${keys[0] ?? 'X1'}]]; the label next to a marker says what it is. Which marked value is ${SPAN_ASK[field]}?`,
    options,
  };
}

/** `earlier` names the state key holding that version's text. */
export function rescanQuestion(earlier = 'earlier_v1'): JudgeQuestion {
  return {
    type: 'noul',
    instructions: `${UPLOAD} \`${earlier}\` is the first page's text of a file already on the application. Is this upload the same document scanned or photographed again (same issuer, same dates, same content), rather than a new or renewed one?`,
  };
}

export function actionQuestion(): JudgeQuestion {
  return {
    type: 'noul',
    instructions: `${UPLOAD} Does the note ask a coordinator to do something, or tell them something they must act on?`,
  };
}

export const URGENCY_LEVELS = [
  'no action or no time pressure',
  'should be handled this week',
  'should be handled today',
  'urgent: a bank or customer deadline is at risk within hours',
] as const;

export function urgencyQuestion(): JudgeQuestion {
  return {
    type: 'score',
    instructions: `${UPLOAD} How urgent is what the note asks?`,
    levels: [...URGENCY_LEVELS],
  };
}

/** Every literal string above, for the version pin (questions.test.ts). */
export function wordingFingerprintSource(): string {
  return JSON.stringify([
    kindQuestion(),
    bankQuestion([{ code: 'B1', name: 'Bank' }]),
    docTypeQuestion([{ docKey: 'k', label: 'K' }]),
    caseQuestion(2),
    sameEntityQuestion(),
    askedForQuestion(),
    legibleQuestion(),
    completeQuestion(),
    spanQuestion('licence_no', ['L1']),
    spanQuestion('expiry', ['E1']),
    spanQuestion('legal_name', ['N1']),
    rescanQuestion(),
    actionQuestion(),
    urgencyQuestion(),
  ]);
}
