/**
 * The judgment port (spec v2 section 7): one call asks a set of typed
 * questions about one piece of state and gets typed answers back. The
 * desk's judgment layer (run.ts) talks only to this interface; `jev.ts`
 * is the one implementation that reaches a provider (Jev / TypeSafe
 * System One) and `fake.ts` the one tests use.
 *
 * Three primitives, nothing else:
 *  - choice: one of a DEFINED set of option keys (every desk question
 *    also offers a no-match option, so the model can always decline);
 *  - noul: the probability that a stated condition holds;
 *  - score: a degree on described levels (0 … n-1).
 *
 * An answer is never free text: the caller only ever receives an option
 * key it offered, a probability or a level. ADVICE ONLY: nothing that
 * implements or calls this port may file, link, reject, mark a
 * duplicate, change a stage, draft or send a message (R1).
 */

export type JudgeQuestion =
  | {
      type: 'choice';
      instructions: string;
      /** option key -> one-line description */
      options: Record<string, string>;
    }
  | { type: 'noul'; instructions: string }
  | { type: 'score'; instructions: string; levels: string[] };

export type JudgeQuestions = Record<string, JudgeQuestion>;

export type JudgeAnswer =
  | {
      type: 'choice';
      choice: string;
      /** option key -> probability (the chosen key included) */
      probabilities: Record<string, number>;
    }
  | { type: 'noul'; p: number }
  | {
      type: 'score';
      /** expected level, may fall between levels */
      score: number;
      confidence: number;
    };

/** Why a call produced no answers. `NOT_CONFIGURED` never leaves a route as anything but 501. */
export type JudgeErrorCode =
  | 'NOT_CONFIGURED'
  | 'TRANSFER_REFUSED'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'BAD_RESPONSE'
  | 'MODEL_MISMATCH'
  | 'PII_BLOCKED'
  | 'STATE_TOO_LARGE';

export type JudgeResult =
  | { ok: true; answers: Record<string, JudgeAnswer>; latencyMs: number }
  | { ok: false; errorCode: JudgeErrorCode; latencyMs: number };

export interface JudgeContext {
  /** The workspace the state belongs to: the transfer register and the
   *  provider's per-tenant accounting key on it. */
  accountId: string;
}

export interface JudgePort {
  /** Never throws: a failure is `{ ok: false }`. */
  ask(
    state: Record<string, unknown>,
    questions: JudgeQuestions,
    ctx: JudgeContext
  ): Promise<JudgeResult>;
}
