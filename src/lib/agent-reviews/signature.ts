/**
 * A pass that says "the server made this analysis, for this person,
 * about this conversation" (agent reviews, migration 403). The analyse
 * route hands it out with the report; the save route keeps the AI part
 * of a review only when the pass matches, so a leader can't edit the
 * AI's score or words before saving. Server-only.
 *
 * `<expiry seconds>.<HMAC-SHA256 base64url>` over the person, the
 * workspace, the agent, the conversation and a hash of the report as
 * `parseCallAnalysis` normalises it; keyed from ENCRYPTION_KEY (a
 * derived key). Good for two hours.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import {
  type CallAnalysis,
  parseCallAnalysis,
} from '@/lib/call-analysis/report';

export const ANALYSIS_PASS_TTL_SECONDS = 2 * 60 * 60;

export interface AnalysisSubject {
  userId: string;
  accountId: string;
  agentId: string;
  kind: 'call' | 'chat';
  targetId: string;
}

function key(secret: string | undefined): Buffer | null {
  if (!secret || secret.length < 32) return null;
  return createHmac('sha256', secret)
    .update('taamul/agent-review-analysis/v1')
    .digest();
}

/**
 * The report as it will be stored, or null when nothing usable. Takes
 * the `{ insights, coaching }` the analyse route answered (and the
 * screen sends back), read by the same rules as the model's answer.
 */
export function normaliseAnalysis(raw: unknown): CallAnalysis | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { insights, coaching } = raw as {
    insights?: unknown;
    coaching?: unknown;
  };
  if (!insights || typeof insights !== 'object' || Array.isArray(insights))
    return null;
  try {
    return parseCallAnalysis(
      JSON.stringify({ ...(insights as object), coaching: coaching ?? null })
    );
  } catch {
    return null;
  }
}

function sign(k: Buffer, s: AnalysisSubject, a: CallAnalysis, exp: number) {
  const digest = createHash('sha256').update(JSON.stringify(a)).digest('hex');
  return createHmac('sha256', k)
    .update(
      [s.userId, s.accountId, s.agentId, s.kind, s.targetId, digest, exp].join(
        '\n'
      )
    )
    .digest('base64url');
}

export function signAnalysis(
  subject: AnalysisSubject,
  analysis: CallAnalysis,
  nowMs: number = Date.now(),
  secret: string | undefined = process.env.ENCRYPTION_KEY
): string | null {
  const k = key(secret);
  if (!k) return null;
  const exp = Math.floor(nowMs / 1000) + ANALYSIS_PASS_TTL_SECONDS;
  return `${exp}.${sign(k, subject, analysis, exp)}`;
}

/** The analysis to store, when `pass` was made for exactly this; else null. */
export function verifyAnalysis(
  subject: AnalysisSubject,
  raw: unknown,
  pass: unknown,
  nowMs: number = Date.now(),
  secret: string | undefined = process.env.ENCRYPTION_KEY
): CallAnalysis | null {
  if (typeof pass !== 'string' || pass.length > 128) return null;
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(pass);
  if (!m) return null;
  const exp = Number(m[1]);
  if (!(exp * 1000 > nowMs)) return null;
  if (exp * 1000 - nowMs > (ANALYSIS_PASS_TTL_SECONDS + 60) * 1000) return null;
  const k = key(secret);
  const analysis = normaliseAnalysis(raw);
  if (!k || !analysis) return null;
  const want = Buffer.from(sign(k, subject, analysis, exp));
  const got = Buffer.from(m[2]);
  return want.length === got.length && timingSafeEqual(want, got)
    ? analysis
    : null;
}
