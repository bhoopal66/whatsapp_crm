/**
 * Customer document reading judgment (lib/doc-reading, migration 386):
 * one TypeSafe request per reading pass, asking which offered kind the
 * document is and how readable its OCR text is.
 *
 * Not a safety check, so it ignores the account's switches, reads no
 * policy and writes no decision-log row. It goes through the gateway (PII
 * guard, AI-transfer gate, size budget, its own `doc_read` breaker, never
 * throws) and runs only for accounts the install allows. The text is
 * masked (`redact` plus dates of birth) and clipped; field values never
 * go, only their names. A failure, or a model other than the pinned one,
 * is `{ ok: false }`.
 */
import { accountEnabled } from '../config';
import type { ErrorCode, TypeSafeGateway } from '../client';
import type { Ts013Config } from '../config';
import {
  DOC_READ_MAX_CANDIDATES,
  DOC_READ_NONE,
  DOC_READ_QS_VERSION,
  READABILITY,
  docTypeQuestion,
  readabilityQuestion,
  type DocReadState,
  type Readability,
} from '../questions/doc-read';
import { redactClipped } from './common';
import { maskDateOfBirth } from './desk-intake';

export interface DocReadInput {
  accountId: string;
  /** OCR text as read. */
  text: string;
  /** Descriptions of the kinds the rules found, most likely first. */
  candidates: string[];
  foundFields: string[];
  missingFields: string[];
  deadlineMs?: number;
}

export type DocReadJudgment =
  | {
      ok: true;
      version: typeof DOC_READ_QS_VERSION;
      /** Index into `candidates`, or null for `none`. */
      typeIndex: number | null;
      pType: number;
      readability: Readability;
      pReadability: number;
      latencyMs: number;
    }
  | {
      ok: false;
      errorCode: ErrorCode | 'MODEL_MISMATCH';
      latencyMs: number;
    };

export const DOC_READ_DEADLINE_MS = 4000;
export const DOC_READ_TEXT_MAX = 3000;

const FIELD = /^[a-z_]{1,40}$/;

export function buildDocReadState(
  input: Omit<DocReadInput, 'accountId'>
): DocReadState {
  const candidates: Record<string, string> = {};
  input.candidates.slice(0, DOC_READ_MAX_CANDIDATES).forEach((c, k) => {
    candidates[`t${k + 1}`] = redactClipped(c, 120);
  });
  const names = (list: string[]) =>
    list.filter((f) => FIELD.test(f)).slice(0, 20);
  return {
    document: {
      text: redactClipped(maskDateOfBirth(input.text ?? ''), DOC_READ_TEXT_MAX),
      found_fields: names(input.foundFields),
      missing_fields: names(input.missingFields),
    },
    candidates,
  };
}

export function buildDocReadQuestions(n: number) {
  return {
    type: docTypeQuestion(Math.max(0, Math.min(n, DOC_READ_MAX_CANDIDATES))),
    readability: readabilityQuestion(),
  };
}

const clamp = (x: unknown): number =>
  typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0;

type RawChoice = {
  choice?: unknown;
  confidence?: unknown;
  probabilities?: Record<string, unknown>;
};

function pOf(a: RawChoice | undefined, pick: string): number {
  const v = a?.probabilities?.[pick];
  return v !== undefined ? clamp(v) : clamp(a?.confidence);
}

export async function runDocReadJudgment(
  deps: { config: Ts013Config; gateway: TypeSafeGateway },
  input: DocReadInput
): Promise<DocReadJudgment> {
  if (!accountEnabled(deps.config, input.accountId))
    return { ok: false, errorCode: 'DISABLED', latencyMs: 0 };
  const n = Math.min(input.candidates.length, DOC_READ_MAX_CANDIDATES);
  const res = await deps.gateway.ask(
    'doc_read',
    buildDocReadState(input),
    buildDocReadQuestions(n),
    input.accountId,
    { deadlineMs: input.deadlineMs ?? DOC_READ_DEADLINE_MS }
  );
  if (!res.ok)
    return { ok: false, errorCode: res.errorCode, latencyMs: res.latencyMs };
  if (res.modelMismatch)
    return { ok: false, errorCode: 'MODEL_MISMATCH', latencyMs: res.latencyMs };
  const answers = res.result.answers as unknown as Record<
    string,
    RawChoice | undefined
  >;
  const r = answers.readability?.choice;
  if (typeof r !== 'string' || !(READABILITY as readonly string[]).includes(r))
    return { ok: false, errorCode: 'BAD_RESPONSE', latencyMs: res.latencyMs };
  const t = answers.type?.choice;
  const m = typeof t === 'string' ? /^t(\d+)$/.exec(t) : null;
  const index = m ? Number(m[1]) - 1 : null;
  // The model can never pick a kind code did not offer.
  if (
    typeof t !== 'string' ||
    (t !== DOC_READ_NONE && (index === null || index < 0 || index >= n))
  )
    return { ok: false, errorCode: 'BAD_RESPONSE', latencyMs: res.latencyMs };
  return {
    ok: true,
    version: DOC_READ_QS_VERSION,
    typeIndex: index,
    pType: pOf(answers.type, t),
    readability: r as Readability,
    pReadability: pOf(answers.readability, r),
    latencyMs: res.latencyMs,
  };
}
