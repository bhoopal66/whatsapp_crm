/**
 * The Jev (TypeSafe System One) implementation of JudgePort. The ONLY
 * file in src/lib/judge that knows Jev's wire details; everything else
 * speaks port.ts.
 *
 * It reuses the house TypeSafe client (lib/typesafe/client.ts) as the
 * `desk_judge` selection caller, so it inherits that client's guards:
 * a last-line PII check (no e-mail, no run of 9+ digits may leave), a
 * request size budget, a per-caller outage breaker, 401/429/422 handling,
 * shape validation of every answer, and a pinned base URL.
 *
 * Environment (read at call time, so a restart is not needed to switch):
 *  - JEV_ENABLED      must be true, else the port is NOT configured.
 *  - JEV_API_KEY      the key; when unset, TYPESAFE_API_KEY (the
 *                     install's existing Jev key) is used, so no second
 *                     copy of the secret is needed. Never logged.
 *  - JEV_BASE_URL     optional; must equal the pinned
 *                     https://api.typesafe.ai (TYPESAFE_BASE_URL in
 *                     client.ts), else NOT configured: the pin exists
 *                     so the key and customer text cannot be redirected.
 *  - JEV_TIMEOUT_MS   per-attempt timeout, default 2000 (200-10000); one
 *                     retry, then no suggestions.
 *  - TYPESAFE_MODEL / TS_ACCOUNT_IDS keep their meaning (pinned model,
 *                     install allowlist of workspaces).
 * Unset or invalid: `jevPort()` is null and the routes answer 501
 * NOT_CONFIGURED; intake is unaffected.
 *
 * Every call is logged in, and may be refused by, the AI transfer
 * register (migration 224, `ai_transfer_check`, destination 'typesafe',
 * purpose 'desk_judge') BEFORE any request is made: no basis on record
 * while the workspace requires one means no outbound request at all.
 *
 * UNVERIFIED (docs.typesafe.ai was unreachable from this environment;
 * the facts below come from the SDK's own types, @typesafe-ai/sdk
 * index.d.mts, and the repo's client, not from the live docs):
 *  - a choice answer carries `probabilities` keyed by every option label
 *    (the SDK types say so; client.ts validates only choice/confidence,
 *    so a missing map falls back to {choice: confidence} here);
 *  - a score answer's `confidence` is comparable to a choice's for the
 *    band thresholds;
 *  - one request may carry ~14 questions of mixed types (the client's
 *    size budget is the only limit enforced here);
 *  - Jev reads the instruction text's backticked names as references to
 *    the state's keys, as every other house question assumes.
 */
import type { Questions } from '@typesafe-ai/sdk';

import {
  aiTransferAllowed,
  type TransferCheck,
} from '@/lib/privacy/ai-transfer';
import {
  TYPESAFE_BASE_URL,
  TypeSafeGateway,
  type ErrorCode,
  type GatewayDeps,
} from '@/lib/typesafe/client';
import {
  accountEnabled,
  loadConfig,
  type Ts013Config,
} from '@/lib/typesafe/config';

import type {
  JudgeAnswer,
  JudgeErrorCode,
  JudgePort,
  JudgeQuestions,
  JudgeResult,
} from './port';

export const JEV_DEFAULT_TIMEOUT_MS = 2000;
export const JEV_PURPOSE = 'desk_judge';

export type JevConfigResult =
  | { ok: true; config: Ts013Config; apiKey: string }
  | {
      ok: false;
      reason: 'disabled' | 'no_key' | 'base_url' | 'invalid';
    };

const str = (v: string | undefined) => {
  const s = v?.trim();
  return s ? s : undefined;
};

export function readJevConfig(
  env: Record<string, string | undefined> = process.env
): JevConfigResult {
  const on = str(env.JEV_ENABLED)?.toLowerCase();
  if (!on || !['1', 'true', 'yes', 'on'].includes(on))
    return { ok: false, reason: 'disabled' };
  const apiKey = str(env.JEV_API_KEY) ?? str(env.TYPESAFE_API_KEY);
  if (!apiKey) return { ok: false, reason: 'no_key' };
  const base = str(env.JEV_BASE_URL);
  if (base && base.replace(/\/+$/, '') !== TYPESAFE_BASE_URL)
    return { ok: false, reason: 'base_url' };
  const t = str(env.JEV_TIMEOUT_MS);
  const timeoutMs = t === undefined ? JEV_DEFAULT_TIMEOUT_MS : Number(t);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 200 || timeoutMs > 10_000)
    return { ok: false, reason: 'invalid' };
  let base013: Ts013Config;
  try {
    base013 = loadConfig(env);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  return {
    ok: true,
    apiKey,
    config: { ...base013, timeoutMs, maxRetries: 1 },
  };
}

function toSdk(questions: JudgeQuestions): Questions {
  const out: Questions = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === 'choice')
      out[id] = {
        type: 'choice',
        instructions: q.instructions,
        criteria: { ...q.options },
      };
    else if (q.type === 'noul')
      out[id] = { type: 'noul', instructions: q.instructions };
    else
      out[id] = {
        type: 'score',
        instructions: q.instructions,
        criteria: q.levels as unknown as [string, string, ...string[]],
      };
  }
  return out;
}

const ERRORS: Partial<Record<ErrorCode, JudgeErrorCode>> = {
  TRANSFER_REFUSED: 'TRANSFER_REFUSED',
  TIMEOUT: 'TIMEOUT',
  BAD_RESPONSE: 'BAD_RESPONSE',
  PII_BLOCKED: 'PII_BLOCKED',
  STATE_TOO_LARGE: 'STATE_TOO_LARGE',
  DISABLED: 'NOT_CONFIGURED',
};

function fromSdk(
  questions: JudgeQuestions,
  answers: Record<string, Record<string, unknown>>
): Record<string, JudgeAnswer> | null {
  const out: Record<string, JudgeAnswer> = {};
  for (const [id, q] of Object.entries(questions)) {
    const a = answers[id];
    if (!a) return null;
    if (q.type === 'choice') {
      const choice = a.choice as string;
      const probs =
        a.probabilities && typeof a.probabilities === 'object'
          ? (a.probabilities as Record<string, number>)
          : { [choice]: Number(a.confidence) };
      out[id] = { type: 'choice', choice, probabilities: { ...probs } };
    } else if (q.type === 'noul') {
      out[id] = { type: 'noul', p: Number(a.noul) };
    } else {
      out[id] = {
        type: 'score',
        score: Number(a.score),
        confidence: Number(a.confidence),
      };
    }
  }
  return out;
}

export interface JevPortDeps {
  config: Ts013Config;
  apiKey: string;
  fetch?: GatewayDeps['fetch'];
  transfer?: TransferCheck;
  now?: () => number;
}

export function createJevPort(deps: JevPortDeps): JudgePort {
  const transfer = deps.transfer ?? aiTransferAllowed;
  const gateway = new TypeSafeGateway({
    config: deps.config,
    apiKey: deps.apiKey,
    fetch: deps.fetch,
    now: deps.now,
    alert: (e) => {
      // codes and statuses only, never state or a response body
      const line = `[judge] ${e.level} ${e.code}: ${e.message}`;
      if (e.level === 'error') console.error(line);
      else console.warn(line);
    },
    // Logs first (ai_transfer_check writes its row) and may refuse: the
    // gateway asks this before it builds any request.
    transferAllowed: (accountId, _check, size) =>
      transfer({
        accountId,
        destination: 'typesafe',
        purpose: JEV_PURPOSE,
        model: deps.config.model,
        bytes: size,
      }),
  });
  return {
    async ask(state, questions, ctx): Promise<JudgeResult> {
      if (!accountEnabled(deps.config, ctx.accountId))
        return { ok: false, errorCode: 'NOT_CONFIGURED', latencyMs: 0 };
      const res = await gateway.ask(
        'desk_judge',
        state,
        toSdk(questions),
        ctx.accountId
      );
      if (!res.ok)
        return {
          ok: false,
          errorCode: ERRORS[res.errorCode] ?? 'UNAVAILABLE',
          latencyMs: res.latencyMs,
        };
      if (res.modelMismatch)
        return {
          ok: false,
          errorCode: 'MODEL_MISMATCH',
          latencyMs: res.latencyMs,
        };
      const answers = fromSdk(
        questions,
        res.result.answers as unknown as Record<string, Record<string, unknown>>
      );
      if (!answers)
        return {
          ok: false,
          errorCode: 'BAD_RESPONSE',
          latencyMs: res.latencyMs,
        };
      return { ok: true, answers, latencyMs: res.latencyMs };
    },
  };
}

let shared: { key: string; port: JudgePort } | null = null;

/**
 * The process-wide port, or null when Jev is not configured for the
 * desk. One instance per configuration: the breakers are its state.
 */
export function jevPort(
  env: Record<string, string | undefined> = process.env
): JudgePort | null {
  const c = readJevConfig(env);
  if (!c.ok) return null;
  const key = `${c.config.model}|${c.config.timeoutMs}|${c.apiKey.length}|${JSON.stringify(c.config.accounts)}`;
  if (shared?.key !== key)
    shared = {
      key,
      port: createJevPort({ config: c.config, apiKey: c.apiKey }),
    };
  return shared.port;
}
