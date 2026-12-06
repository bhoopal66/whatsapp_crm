/**
 * A sales call's analysis (migration 400): what the model is asked to
 * fill in, and the strict reading of its answer. Pure and safe for the
 * browser (the panel imports the types and limits), so it imports
 * nothing.
 *
 * Two halves, stored apart:
 *   insights  the customer and the deal: shown to whoever may read the
 *             transcript.
 *   coaching  our team member's score and advice: shown only to a team
 *             leader and up or a call reviewer (the route decides).
 *
 * Whatever the model answers, only what fits is kept: known values for
 * the enums, a whole score from 1 to 10, every text cleaned of control
 * characters, clipped, and lists capped. A field it got wrong is empty,
 * never invented.
 */

export const SENTIMENTS = ['positive', 'neutral', 'negative', 'mixed'] as const;
export type Sentiment = (typeof SENTIMENTS)[number];

export const ENGAGEMENT_LEVELS = ['high', 'medium', 'low'] as const;
export type EngagementLevel = (typeof ENGAGEMENT_LEVELS)[number];

export const STEP_OWNERS = ['us', 'customer'] as const;
export type StepOwner = (typeof STEP_OWNERS)[number];

/** List lengths and text lengths, also quoted to the model. */
export const LIMITS = {
  keyPhrases: 8,
  painPoints: 6,
  opportunities: 5,
  competitorMentions: 5,
  nextSteps: 6,
  strengths: 4,
  improvements: 4,
  item: 200,
  summary: 400,
  when: 60,
} as const;

export interface NextStep {
  owner: StepOwner;
  action: string;
  /** As the call put it ("by Thursday"), or null. */
  when: string | null;
}

export interface CallInsights {
  sentiment: { overall: Sentiment | null; summary: string };
  keyPhrases: string[];
  painPoints: string[];
  opportunities: string[];
  competitorMentions: string[];
  engagement: { level: EngagementLevel | null; summary: string };
  nextSteps: NextStep[];
}

export interface CallCoaching {
  /** Out of 10, whole. */
  score: number;
  strengths: string[];
  improvements: string[];
}

export interface CallAnalysis {
  insights: CallInsights;
  /** Null when the model gave no usable score. */
  coaching: CallCoaching | null;
}

const CONTROL =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

function text(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const s = v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

function list(v: unknown, cap: number, max: number = LIMITS.item): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    const s = text(item, max);
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
    if (out.length === cap) break;
  }
  return out;
}

function oneOf<T extends string>(v: unknown, values: readonly T[]): T | null {
  return typeof v === 'string' && (values as readonly string[]).includes(v)
    ? (v as T)
    : null;
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

/** The first `{` to the last `}` of the answer, parsed; else null. */
export function extractJsonObject(answer: string): unknown {
  const start = answer.indexOf('{');
  const end = answer.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(answer.slice(start, end + 1));
  } catch {
    return null;
  }
}

function nextSteps(v: unknown): NextStep[] {
  if (!Array.isArray(v)) return [];
  const out: NextStep[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    const o = obj(raw);
    const owner = oneOf(o.owner, STEP_OWNERS);
    const action = text(o.action, LIMITS.item);
    if (!owner || !action) continue;
    const id = `${owner}:${action.toLowerCase()}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ owner, action, when: text(o.when, LIMITS.when) || null });
    if (out.length === LIMITS.nextSteps) break;
  }
  return out;
}

function coaching(v: unknown): CallCoaching | null {
  const o = obj(v);
  const score = o.score;
  if (
    typeof score !== 'number' ||
    !Number.isInteger(score) ||
    score < 1 ||
    score > 10
  )
    return null;
  return {
    score,
    strengths: list(o.strengths, LIMITS.strengths),
    improvements: list(o.improvements, LIMITS.improvements),
  };
}

/** Whether anything at all was found: an all-empty answer is a failure. */
export function hasContent(i: CallInsights): boolean {
  return Boolean(
    i.sentiment.overall ||
    i.sentiment.summary ||
    i.engagement.level ||
    i.keyPhrases.length ||
    i.painPoints.length ||
    i.opportunities.length ||
    i.competitorMentions.length ||
    i.nextSteps.length
  );
}

/** The model's answer, kept to what fits; null when nothing usable. */
export function parseCallAnalysis(answer: string): CallAnalysis | null {
  const parsed = extractJsonObject(answer);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return null;
  const o = parsed as Record<string, unknown>;
  const sentiment = obj(o.sentiment);
  const engagement = obj(o.engagement);
  const insights: CallInsights = {
    sentiment: {
      overall: oneOf(sentiment.overall, SENTIMENTS),
      summary: text(sentiment.summary, LIMITS.summary),
    },
    keyPhrases: list(o.keyPhrases, LIMITS.keyPhrases),
    painPoints: list(o.painPoints, LIMITS.painPoints),
    opportunities: list(o.opportunities, LIMITS.opportunities),
    competitorMentions: list(o.competitorMentions, LIMITS.competitorMentions),
    engagement: {
      level: oneOf(engagement.level, ENGAGEMENT_LEVELS),
      summary: text(engagement.summary, LIMITS.summary),
    },
    nextSteps: nextSteps(o.nextSteps),
  };
  if (!hasContent(insights)) return null;
  return { insights, coaching: coaching(o.coaching) };
}

/**
 * A stored row read back (jsonb from the service role): the same rules,
 * so a row written by an older or hand-edited version still renders
 * safely. Null when it holds nothing.
 */
export function readStoredInsights(v: unknown): CallInsights | null {
  const parsed = parseCallAnalysis(JSON.stringify(v ?? null));
  return parsed?.insights ?? null;
}

export function readStoredCoaching(v: unknown): CallCoaching | null {
  return coaching(v);
}
