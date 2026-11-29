/**
 * Bands, not percentages: a judgment is shown as STRONG, POSSIBLE or not
 * at all. Pure, so the rules are tested.
 *
 *  - choice: STRONG when the chosen option's probability is at least
 *    `strong` AND it leads the runner-up by at least `margin`; POSSIBLE
 *    at `possible` or more; a no-match option is never banded.
 *  - noul: the answer is 'yes' (p >= 0.5) or 'no', banded on max(p, 1-p).
 *  - score: the level nearest the expected score, banded on confidence.
 *  - A STRONG band that the weekly precision demoted (247) shows as
 *    POSSIBLE, for that question version and bank (or every bank).
 *
 * Defaults (247): Strong >= 0.90, Possible >= 0.60, margin 0.10, until
 * the evaluation sets them; a per-question override wins.
 */
export type Band = 'strong' | 'possible' | 'none';

export interface BandThresholds {
  strong: number;
  possible: number;
  margin: number;
}

export interface JudgeSettings {
  enabled: boolean;
  mode: 'shadow' | 'live';
  strongMin: number;
  possibleMin: number;
  marginMin: number;
  targetPrecision: number;
  thresholds: Record<string, Partial<BandThresholds>>;
  updatedAt: string | null;
  demoted: { questionId: string; questionVersion: string; bankCode: string }[];
}

export const DEFAULT_SETTINGS: JudgeSettings = {
  enabled: false,
  mode: 'shadow',
  strongMin: 0.9,
  possibleMin: 0.6,
  marginMin: 0.1,
  targetPrecision: 0.98,
  thresholds: {},
  updatedAt: null,
  demoted: [],
};

export function thresholdsFor(
  s: JudgeSettings,
  questionId: string
): BandThresholds {
  const o = s.thresholds[questionId] ?? {};
  const strong = o.strong ?? s.strongMin;
  const possible = Math.min(o.possible ?? s.possibleMin, strong);
  return { strong, possible, margin: o.margin ?? s.marginMin };
}

const finite01 = (x: unknown): number =>
  typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0;

export interface ChoiceReading {
  choice: string;
  p: number;
  runnerUp: number;
  band: Band;
}

export function readChoice(
  choice: string,
  probabilities: Record<string, number>,
  noMatch: readonly string[],
  t: BandThresholds
): ChoiceReading {
  const p = finite01(probabilities[choice]);
  const others = Object.entries(probabilities)
    .filter(([k]) => k !== choice)
    .map(([, v]) => finite01(v));
  const runnerUp = others.length ? Math.max(...others) : 0;
  let band: Band = 'none';
  if (!noMatch.includes(choice)) {
    if (p >= t.strong && p - runnerUp >= t.margin) band = 'strong';
    else if (p >= t.possible) band = 'possible';
  }
  return { choice, p, runnerUp, band };
}

export interface NoulReading {
  answer: 'yes' | 'no';
  p: number;
  band: Band;
}

export function readNoul(p: number, t: BandThresholds): NoulReading {
  const x = finite01(p);
  const answer = x >= 0.5 ? 'yes' : 'no';
  const sure = Math.max(x, 1 - x);
  const band: Band =
    sure >= t.strong ? 'strong' : sure >= t.possible ? 'possible' : 'none';
  return { answer, p: x, band };
}

export function readScore(
  score: number,
  confidence: number,
  levels: number,
  t: BandThresholds
): { level: number; band: Band } {
  const level = Math.max(
    0,
    Math.min(levels - 1, Math.round(Number.isFinite(score) ? score : 0))
  );
  const c = finite01(confidence);
  const band: Band =
    c >= t.strong ? 'strong' : c >= t.possible ? 'possible' : 'none';
  return { level, band };
}

/** STRONG becomes POSSIBLE while the weekly check holds it demoted. */
export function shownBand(
  band: Band,
  s: JudgeSettings,
  questionId: string,
  questionVersion: string,
  bankCode: string | null
): Band {
  if (band !== 'strong') return band;
  const banks = new Set(['*', bankCode ?? '-']);
  const demoted = s.demoted.some(
    (d) =>
      d.questionId === questionId &&
      d.questionVersion === questionVersion &&
      banks.has(d.bankCode)
  );
  return demoted ? 'possible' : band;
}

/** Parses 247's desk_jev_settings_get jsonb defensively. */
export function parseSettings(raw: unknown): JudgeSettings {
  const r = (raw ?? {}) as Record<string, unknown>;
  const num = (v: unknown, d: number) => {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : d;
  };
  const thresholds: JudgeSettings['thresholds'] = {};
  if (r.thresholds && typeof r.thresholds === 'object')
    for (const [q, o] of Object.entries(
      r.thresholds as Record<string, unknown>
    )) {
      if (!o || typeof o !== 'object') continue;
      const v = o as Record<string, unknown>;
      const t: Partial<BandThresholds> = {};
      for (const k of ['strong', 'possible', 'margin'] as const)
        if (typeof v[k] === 'number') t[k] = v[k] as number;
      thresholds[q] = t;
    }
  const demoted = Array.isArray(r.demoted)
    ? (r.demoted as Record<string, unknown>[])
        .filter((d) => d && typeof d.question_id === 'string')
        .map((d) => ({
          questionId: String(d.question_id),
          questionVersion: String(d.question_version),
          bankCode: String(d.bank_code),
        }))
    : [];
  return {
    enabled: r.enabled === true,
    mode: r.mode === 'live' ? 'live' : 'shadow',
    strongMin: num(r.strong_min, DEFAULT_SETTINGS.strongMin),
    possibleMin: num(r.possible_min, DEFAULT_SETTINGS.possibleMin),
    marginMin: num(r.margin_min, DEFAULT_SETTINGS.marginMin),
    targetPrecision: num(r.target_precision, DEFAULT_SETTINGS.targetPrecision),
    thresholds,
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : null,
    demoted,
  };
}
