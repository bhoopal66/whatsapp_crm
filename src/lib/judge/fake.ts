/**
 * A JudgePort for tests: answers from a script, records every state and
 * question set it was asked, and can fail on demand. Never makes a
 * network call.
 */
import type {
  JudgeAnswer,
  JudgeErrorCode,
  JudgePort,
  JudgeQuestions,
  JudgeResult,
} from './port';

export interface FakeCall {
  state: Record<string, unknown>;
  questions: JudgeQuestions;
  accountId: string;
}

/** A scripted answer: a choice key (0.95 sure), a noul p, or a full answer. */
export type FakeSpec =
  | string
  | number
  | { choice: string; p: number; runnerUp?: { key: string; p: number } }
  | JudgeAnswer;

type Answers = Record<string, FakeSpec | undefined>;

export type FakeScript =
  Answers | ((call: FakeCall, n: number) => Answers | JudgeErrorCode);

function answerFor(
  q: JudgeQuestions[string],
  spec: FakeSpec | undefined
): JudgeAnswer {
  if (spec && typeof spec === 'object' && 'type' in spec) return spec;
  if (q.type === 'noul')
    return { type: 'noul', p: typeof spec === 'number' ? spec : 0.5 };
  if (q.type === 'score')
    return {
      type: 'score',
      score: typeof spec === 'number' ? spec : 0,
      confidence: 0.95,
    };
  const keys = Object.keys(q.options);
  const pick =
    typeof spec === 'string'
      ? { choice: spec, p: 0.95 }
      : spec && typeof spec === 'object' && 'choice' in spec
        ? spec
        : { choice: keys[keys.length - 1]!, p: 0.95 };
  if (!keys.includes(pick.choice))
    throw new Error(`fake: ${pick.choice} not offered (${keys.join(',')})`);
  const probabilities: Record<string, number> = {};
  const rest =
    keys.length > 1
      ? (1 -
          pick.p -
          ('runnerUp' in pick && pick.runnerUp ? pick.runnerUp.p : 0)) /
        Math.max(
          1,
          keys.length - 1 - ('runnerUp' in pick && pick.runnerUp ? 1 : 0)
        )
      : 0;
  for (const k of keys) probabilities[k] = Math.max(0, rest);
  if ('runnerUp' in pick && pick.runnerUp)
    probabilities[pick.runnerUp.key] = pick.runnerUp.p;
  probabilities[pick.choice] = pick.p;
  return { type: 'choice', choice: pick.choice, probabilities };
}

export function fakeJudge(script: FakeScript = {}): JudgePort & {
  calls: FakeCall[];
} {
  const calls: FakeCall[] = [];
  return {
    calls,
    async ask(state, questions, ctx): Promise<JudgeResult> {
      const call = { state, questions, accountId: ctx.accountId };
      calls.push(call);
      const s =
        typeof script === 'function' ? script(call, calls.length) : script;
      if (typeof s === 'string')
        return { ok: false, errorCode: s, latencyMs: 5 };
      const answers: Record<string, JudgeAnswer> = {};
      for (const [id, q] of Object.entries(questions))
        answers[id] = answerFor(q, s[id]);
      return { ok: true, answers, latencyMs: 12 };
    },
  };
}
