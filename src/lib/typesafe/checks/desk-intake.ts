/**
 * Desk intake judgment (lib/desk judge runner, migration 367): one
 * TypeSafe request per case-desk upload asking only the questions its
 * inputs allow (J1 kind, J2 bank, J3 document type, J6 requested slot,
 * J7 legible/complete, J9 re-scan, J10 needs action/urgency). The rows it
 * returns go verbatim to `desk_judgment_record`.
 *
 * Not a safety check, so it ignores the account's switches, reads no
 * policy and writes no decision-log row. It goes through the gateway (PII
 * guard, AI-transfer gate, size budget, its own `desk_intake` breaker,
 * never throws) and runs only for accounts the install allows. Every text
 * is masked (`redact` plus dates of birth) and clipped; text only, never
 * file bytes. 2 s deadline, one retry on timeout, then `{ ok: false }`:
 * the item is shown with no suggestions and intake never waits on Jev.
 */
import { createHash } from 'node:crypto';
import type { Questions } from '@typesafe-ai/sdk';
import { accountEnabled } from '../config';
import type { ErrorCode, TypeSafeGateway } from '../client';
import type { Ts013Config } from '../config';
import { normaliseDigits } from '../redact';
import {
  bankQuestion,
  completeQuestion,
  DESK_INTAKE_KINDS,
  DESK_INTAKE_MAX_PREVIOUS,
  DESK_INTAKE_PREVIOUS_IDS,
  DESK_INTAKE_QS_VERSION,
  DOC_OTHER,
  DOC_UNREADABLE,
  docTypeQuestion,
  kindQuestion,
  legibleQuestion,
  needsActionQuestion,
  NO_BANK,
  sameAsQuestion,
  slotQuestion,
  URGENCY_LEVELS,
  urgencyQuestion,
  type DeskIntakeState,
} from '../questions/desk-intake';
import { redactClipped } from './common';

export interface DeskIntakeInput {
  accountId: string;
  /** J1: the item has no valid kind. */
  askKind?: boolean;
  /** J2: asked only when given and non-empty. */
  banks?: { code: string; name: string; aliases: string[] }[];
  caption?: string | null;
  note?: string | null;
  fileName?: string | null;
  /** Extracted text per page; empty or absent = no file text. */
  pages?: string[];
  pageCount?: number;
  /** J3: the bank's checklist. */
  docTypes?: { key: string; definition: string }[];
  /** J6: the slot a pending_doc was filed to. */
  slot?: { key: string; definition: string };
  /** J9: existing versions on the case, up to three. */
  previous?: { label: string; text: string }[];
  /**
   * A filed case file (394): only J9 is wanted, so J7 (legible,
   * complete) is not asked. The file's text is still sent: J9 reads it.
   */
  rescanOnly?: boolean;
  /** J10: an info item. */
  info?: { note: string; stage: string };
  deadlineMs?: number;
}

/** One row of `desk_judgment_record(p_rows)`; shape pinned by its CHECKs. */
export interface DeskJudgmentRow {
  question_id: string;
  answer: string;
  probabilities: Record<string, number>;
  p_answer: number;
}

export type DeskIntakeJudgment =
  | {
      ok: true;
      version: typeof DESK_INTAKE_QS_VERSION;
      stateSha256: string;
      latencyMs: number;
      rows: DeskJudgmentRow[];
    }
  | {
      ok: false;
      errorCode: ErrorCode | 'MODEL_MISMATCH' | 'NOTHING_TO_ASK';
      latencyMs: number;
    };

export const DESK_INTAKE_DEADLINE_MS = 2000;

/** `desk_judgment_record`'s answer CHECK; also what a code-given label must be. */
const LABEL = /^[A-Za-z0-9_]{1,64}$/;

const FIRST_PAGE_MAX = 2000;
const SECOND_PAGE_MAX = 1500;
const PREVIOUS_MAX = 1500;

const MONTH =
  '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const DATE = [
  '\\d{4}[./-]\\d{1,2}[./-]\\d{1,2}', // 1985-03-12
  '\\d{1,2}[./\\-\\s]\\d{1,2}[./\\-\\s]\\d{2,4}', // 12/03/1985, 12 03 85
  `\\d{1,2}(?:st|nd|rd|th)?[\\s./-]*${MONTH}[\\s./,-]*\\d{2,4}`, // 12 Mar 1985
  `${MONTH}\\s*\\d{1,2}(?:st|nd|rd|th)?,?\\s*\\d{2,4}`, // March 12, 1985
].join('|');
const DOB_LABEL =
  '(?:date\\s*of\\s*birth|birth\\s*date|\\bd\\.?\\s?o\\.?\\s?b\\b\\.?|\\bborn(?:\\s+on)?\\b|تاريخ\\s*الميلاد|تاريخ\\s*الولادة)';
const GAP = '[\\s:：\\-–.,/()|]{0,6}';
// A label, then optionally a second label (bilingual cards print
// "Date of Birth / تاريخ الميلاد"), then the date within a few characters.
const DOB = new RegExp(
  `(${DOB_LABEL}${GAP}(?:${DOB_LABEL}${GAP})?)(?:${DATE})(?!\\d)`,
  'giu'
);

/**
 * Masks a date that follows a date-of-birth label as `[DOB]`, keeping the
 * label. `redact` exempts dates (expiry and issue dates are what the desk
 * needs), so a birth date is only recognisable by its label. Digits are
 * folded to ASCII first so Arabic-Indic dates are caught too.
 */
export function maskDateOfBirth(text: string): string {
  return normaliseDigits(text).replace(DOB, (_m, label: string) => {
    return `${label}[DOB]`;
  });
}

/** Mask a date of birth, then redact and clip like every other sender. */
const mask = (text: string | null | undefined, max: number): string =>
  redactClipped(maskDateOfBirth(text ?? ''), max);

/** Code-given labels the record CHECK accepts, without the no-match labels. */
function offered(labels: string[], reserved: string[]): string[] {
  const seen = new Set<string>(reserved);
  const out: string[] = [];
  for (const l of labels)
    if (LABEL.test(l) && !seen.has(l)) {
      seen.add(l);
      out.push(l);
    }
  return out;
}

interface Plan {
  kind: boolean;
  banks: { code: string; name: string; aliases: string[] }[];
  docTypes: { key: string; definition: string }[];
  slot: boolean;
  file: boolean;
  /** J7: a file's legibility and completeness, unless rescanOnly. */
  quality: boolean;
  previous: { label: string; text: string }[];
  info: boolean;
}

function plan(input: Omit<DeskIntakeInput, 'accountId'>): Plan {
  const file = (input.pages?.length ?? 0) > 0;
  const bankCodes = offered(
    (input.banks ?? []).map((b) => b.code),
    [NO_BANK]
  );
  const docKeys = offered(
    (input.docTypes ?? []).map((d) => d.key),
    [DOC_OTHER, DOC_UNREADABLE]
  );
  return {
    kind: input.askKind === true,
    banks: bankCodes.map((c) => input.banks!.find((b) => b.code === c)!),
    docTypes: file
      ? docKeys.map((k) => input.docTypes!.find((d) => d.key === k)!)
      : [],
    slot: file && !!input.slot,
    file,
    quality: file && input.rescanOnly !== true,
    previous: file
      ? (input.previous ?? []).slice(0, DESK_INTAKE_MAX_PREVIOUS)
      : [],
    info: !!input.info,
  };
}

export function buildDeskIntakeQuestions(
  input: Omit<DeskIntakeInput, 'accountId'>
): Questions {
  const p = plan(input);
  const q: Questions = {};
  if (p.kind) q.J1 = kindQuestion();
  if (p.banks.length) q.J2 = bankQuestion(p.banks.map((b) => b.code));
  if (p.docTypes.length) q.J3 = docTypeQuestion(p.docTypes.map((d) => d.key));
  if (p.slot) q.J6 = slotQuestion();
  if (p.quality) {
    q.J7a = legibleQuestion();
    q.J7b = completeQuestion();
  }
  p.previous.forEach((_, k) => {
    const id = DESK_INTAKE_PREVIOUS_IDS[k]!;
    q[id] = sameAsQuestion(id);
  });
  if (p.info) {
    q.J10a = needsActionQuestion();
    q.J10b = urgencyQuestion();
  }
  return q;
}

export function buildDeskIntakeState(
  input: Omit<DeskIntakeInput, 'accountId'>
): DeskIntakeState {
  const p = plan(input);
  const state: DeskIntakeState = {
    upload: {
      caption: mask(input.caption, 300),
      note: mask(input.note, 500),
      file_name: mask(input.fileName, 120),
    },
  };
  if (p.file) {
    const pages = input.pages!;
    // Page 1 answers J1/J3/J6/J9; page 2 only matters for J7.
    const sent = [mask(pages[0], FIRST_PAGE_MAX)];
    if (pages.length > 1) sent.push(mask(pages[1], SECOND_PAGE_MAX));
    const count = input.pageCount ?? pages.length;
    state.document = {
      page_count: Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0,
      pages: sent,
    };
  }
  if (p.banks.length) {
    state.banks = {};
    for (const b of p.banks)
      state.banks[b.code] = {
        name: mask(b.name, 80),
        aliases: b.aliases.slice(0, 8).map((a) => mask(a, 60)),
      };
  }
  if (p.docTypes.length) {
    state.document_types = {};
    for (const d of p.docTypes)
      state.document_types[d.key] = mask(d.definition, 160);
  }
  if (p.slot)
    state.requested_document = {
      key: mask(input.slot!.key, 64),
      definition: mask(input.slot!.definition, 160),
    };
  if (p.previous.length) {
    state.previous = {};
    p.previous.forEach((v, k) => {
      state.previous![DESK_INTAKE_PREVIOUS_IDS[k]!] = {
        label: mask(v.label, 60),
        text: mask(v.text, PREVIOUS_MAX),
      };
    });
  }
  if (p.info)
    state.info = {
      note: mask(input.info!.note, 1000),
      stage: mask(input.info!.stage, 60),
    };
  return state;
}

const clamp = (x: unknown): number =>
  typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0;

type RawAnswer = {
  choice?: unknown;
  confidence?: unknown;
  probabilities?: Record<string, unknown>;
  noul?: unknown;
  score?: unknown;
};

function noulRow(id: string, a: RawAnswer | undefined): DeskJudgmentRow | null {
  if (typeof a?.noul !== 'number' || !Number.isFinite(a.noul)) return null;
  const p = clamp(a.noul);
  return {
    question_id: id,
    answer: p >= 0.5 ? 'yes' : 'no',
    probabilities: { yes: p, no: 1 - p },
    p_answer: Math.max(p, 1 - p),
  };
}

function choiceRow(
  id: string,
  a: RawAnswer | undefined,
  labels: string[]
): DeskJudgmentRow | null {
  const pick = a?.choice;
  // The model can never pick a value code did not offer.
  if (typeof pick !== 'string' || !labels.includes(pick)) return null;
  const probabilities: Record<string, number> = {};
  for (const l of labels)
    if (a?.probabilities && l in a.probabilities)
      probabilities[l] = clamp(a.probabilities[l]);
  return {
    question_id: id,
    answer: pick,
    probabilities,
    p_answer:
      pick in probabilities ? probabilities[pick]! : clamp(a?.confidence),
  };
}

/**
 * Urgency: the expected score is rounded to the nearest rubric level and
 * stored as that level's label. Probabilities are re-keyed from score
 * indices to labels. p_answer is the SDK's reported confidence; without
 * one, the probability of the rounded level.
 */
function scoreRow(
  id: string,
  a: RawAnswer | undefined
): DeskJudgmentRow | null {
  if (typeof a?.score !== 'number' || !Number.isFinite(a.score)) return null;
  const top = URGENCY_LEVELS.length - 1;
  const level = Math.max(0, Math.min(top, Math.round(a.score)));
  const probabilities: Record<string, number> = {};
  URGENCY_LEVELS.forEach((label, k) => {
    const v = a.probabilities?.[String(k)];
    if (v !== undefined) probabilities[label] = clamp(v);
  });
  const answer = URGENCY_LEVELS[level]!;
  return {
    question_id: id,
    answer,
    probabilities,
    p_answer:
      typeof a.confidence === 'number' && Number.isFinite(a.confidence)
        ? clamp(a.confidence)
        : (probabilities[answer] ?? 0),
  };
}

function rowsFrom(
  input: Omit<DeskIntakeInput, 'accountId'>,
  answers: Record<string, RawAnswer | undefined>
): DeskJudgmentRow[] {
  const p = plan(input);
  const rows: (DeskJudgmentRow | null)[] = [];
  if (p.kind) rows.push(choiceRow('J1', answers.J1, [...DESK_INTAKE_KINDS]));
  if (p.banks.length)
    rows.push(
      choiceRow('J2', answers.J2, [...p.banks.map((b) => b.code), NO_BANK])
    );
  if (p.docTypes.length)
    rows.push(
      choiceRow('J3', answers.J3, [
        ...p.docTypes.map((d) => d.key),
        DOC_OTHER,
        DOC_UNREADABLE,
      ])
    );
  if (p.slot) rows.push(noulRow('J6', answers.J6));
  if (p.quality) {
    rows.push(noulRow('J7a', answers.J7a));
    rows.push(noulRow('J7b', answers.J7b));
  }
  p.previous.forEach((_, k) => {
    const id = DESK_INTAKE_PREVIOUS_IDS[k]!;
    rows.push(noulRow(id, answers[id]));
  });
  if (p.info) {
    rows.push(noulRow('J10a', answers.J10a));
    rows.push(scoreRow('J10b', answers.J10b));
  }
  return rows.filter(
    (r): r is DeskJudgmentRow => r !== null && LABEL.test(r.answer)
  );
}

export async function runDeskIntakeJudgment(
  deps: { config: Ts013Config; gateway: TypeSafeGateway },
  input: DeskIntakeInput
): Promise<DeskIntakeJudgment> {
  if (!accountEnabled(deps.config, input.accountId))
    return { ok: false, errorCode: 'DISABLED', latencyMs: 0 };
  const questions = buildDeskIntakeQuestions(input);
  if (Object.keys(questions).length === 0)
    return { ok: false, errorCode: 'NOTHING_TO_ASK', latencyMs: 0 };
  const state = buildDeskIntakeState(input);
  const ask = () =>
    deps.gateway.ask('desk_intake', state, questions, input.accountId, {
      deadlineMs: input.deadlineMs ?? DESK_INTAKE_DEADLINE_MS,
    });
  let res = await ask();
  let latencyMs = res.latencyMs;
  if (!res.ok && res.errorCode === 'TIMEOUT') {
    res = await ask();
    latencyMs += res.latencyMs;
  }
  if (!res.ok) return { ok: false, errorCode: res.errorCode, latencyMs };
  if (res.modelMismatch)
    return { ok: false, errorCode: 'MODEL_MISMATCH', latencyMs };
  return {
    ok: true,
    version: DESK_INTAKE_QS_VERSION,
    stateSha256: createHash('sha256')
      .update(JSON.stringify(state))
      .digest('hex'),
    latencyMs,
    rows: rowsFrom(
      input,
      res.result.answers as unknown as Record<string, RawAnswer | undefined>
    ),
  };
}
