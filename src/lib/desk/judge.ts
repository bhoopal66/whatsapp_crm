/**
 * Jev on the case desk's uploads (migration 367): the settings as the
 * database answers them. Pure, so it is tested without a database. The
 * database decides who may change them and what is shown.
 */

/** Per bank: off, shadow (answered and stored, never shown), or on. */
export const JUDGE_MODES = ['off', 'shadow', 'on'] as const;
export type JudgeMode = (typeof JUDGE_MODES)[number];

/** 367's question id shape (J1 … J10, a letter for a part: J7a). */
export const JUDGE_QUESTION_ID = /^J[0-9]{1,2}[a-z]?$/;

export interface JudgeThreshold {
  questionId: string;
  strong: number | null;
  possible: number | null;
  demotedAt: string | null;
}

export interface JudgeSettings {
  enabled: boolean;
  strongTarget: number;
  banks: { bankCode: string; mode: JudgeMode }[];
  thresholds: JudgeThreshold[];
}

/**
 * Whether the Sorting queue should ask for Jev's shown answers at all: not
 * while the workspace switch is off or no bank is in mode "On" (the read
 * would always come back empty). Settings that could not be read are not
 * passed here: the caller then keeps asking, and the database decides.
 */
export function jevMayShow(s: JudgeSettings): boolean {
  return s.enabled && s.banks.some((b) => b.mode === 'on');
}

const MODES: ReadonlySet<string> = new Set(JUDGE_MODES);

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

const numOrNull = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/**
 * 367's desk_judge_settings_get as JudgeSettings. Fails safe: anything
 * unreadable reads as off.
 */
export function parseJudgeSettings(v: unknown): JudgeSettings {
  let o = obj(v);
  if (!('enabled' in o) && Object.keys(o).length === 1)
    o = obj(Object.values(o)[0]);
  const banks = Array.isArray(o.banks) ? o.banks : [];
  const thresholds = Array.isArray(o.thresholds) ? o.thresholds : [];
  return {
    enabled: o.enabled === true,
    strongTarget: numOrNull(o.strong_target) ?? 0.98,
    banks: banks.flatMap((b) => {
      const r = obj(b);
      return typeof r.bank_code === 'string'
        ? [
            {
              bankCode: r.bank_code,
              mode: (MODES.has(String(r.mode)) ? r.mode : 'off') as JudgeMode,
            },
          ]
        : [];
    }),
    thresholds: thresholds.flatMap((t) => {
      const r = obj(t);
      return typeof r.question_id === 'string'
        ? [
            {
              questionId: r.question_id,
              strong: numOrNull(r.strong),
              possible: numOrNull(r.possible),
              demotedAt: typeof r.demoted_at === 'string' ? r.demoted_at : null,
            },
          ]
        : [];
    }),
  };
}

/** A threshold from a request body: null, or a number in (0, 1]. */
export function thresholdValue(v: unknown): number | null | undefined {
  if (v === null) return null;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1
    ? v
    : undefined;
}

/** A threshold typed in the settings: '' is null (that band never given). */
export function parseThresholdInput(s: string): number | null | undefined {
  const t = s.trim();
  return t === '' ? null : thresholdValue(Number(t));
}

/** The route's and 367's rule: each null or in (0, 1], Possible <= Strong. */
export function thresholdPairError(
  strong: number | null | undefined,
  possible: number | null | undefined
): 'range' | 'order' | null {
  if (strong === undefined || possible === undefined) return 'range';
  if (strong !== null && possible !== null && possible > strong) return 'order';
  return null;
}

// ---------- what a sorter is shown (migration 373) ----------

/** The bands a sorter may see; 'none' is never shown. */
export const JUDGE_SHOWN_BANDS = ['strong', 'possible'] as const;
export type JudgeBand = (typeof JUDGE_SHOWN_BANDS)[number];

/** One shown judgment: an option label and its band. Advice only. */
export interface ShownJudgment {
  questionId: string;
  answer: string;
  band: JudgeBand;
}

const ANSWER_LABEL = /^[A-Za-z0-9_]{1,64}$/;
const BANDS: ReadonlySet<string> = new Set(JUDGE_SHOWN_BANDS);

/** Screen order J1 … J10b: by number, then part. */
function questionOrder(id: string): number {
  const m = /^J([0-9]{1,2})([a-z]?)$/.exec(id);
  return m ? Number(m[1]) * 100 + (m[2] ? m[2].charCodeAt(0) - 96 : 0) : 1e6;
}

/**
 * 373's desk_judgments_shown rows as the sorting queue shows them. Fails
 * closed a second time after the database: only a row stored in mode
 * 'on', marked shown, with a Strong or Possible band and an option-shaped
 * answer is kept; one per question (the first), in question order.
 */
export function visibleJudgments(rows: unknown): ShownJudgment[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const out: ShownJudgment[] = [];
  for (const row of rows) {
    const r = obj(row);
    if (r.mode !== 'on' || r.shown !== true) continue;
    if (typeof r.band !== 'string' || !BANDS.has(r.band)) continue;
    const q = r.question_id;
    const a = r.answer;
    if (typeof q !== 'string' || !JUDGE_QUESTION_ID.test(q) || seen.has(q))
      continue;
    if (typeof a !== 'string' || !ANSWER_LABEL.test(a)) continue;
    seen.add(q);
    out.push({ questionId: q, answer: a, band: r.band as JudgeBand });
  }
  return out.sort(
    (x, y) => questionOrder(x.questionId) - questionOrder(y.questionId)
  );
}

/** A band's badge: its key under Desk.jevRead.bands and its tone. */
export function bandBadge(band: JudgeBand): {
  labelKey: `bands.${JudgeBand}`;
  className: string;
} {
  return band === 'strong'
    ? { labelKey: 'bands.strong', className: 'bg-success-soft text-success' }
    : { labelKey: 'bands.possible', className: 'bg-info-soft text-info' };
}

/**
 * How a shown answer is worded: the question's key under
 * Desk.jevRead.questions, and the answer as a key under Desk.jevRead.answers
 * or a bank code / document key the screen names itself. An answer this
 * screen does not know reads `unknown`, never the raw label.
 */
export type JudgmentWording =
  | { question: string; kind: 'key'; key: string }
  | { question: string; kind: 'bank'; code: string }
  | { question: string; kind: 'doc'; key: string };

const YES_NO_QUESTIONS: Record<string, string> = {
  J6: 'slot',
  J7a: 'legible',
  J7b: 'complete',
  J9a: 'sameAs',
  J9b: 'sameAs',
  J9c: 'sameAs',
  J10a: 'needsAction',
};
const KINDS = new Set(['new_case', 'pending_doc', 'info', 'not_case_related']);
const URGENCY = new Set(['low', 'medium', 'high', 'urgent']);

/** The questions a threshold is set for, in screen order (J9a-c: re-scans). */
export const JUDGE_THRESHOLD_QUESTIONS = [
  'J1',
  'J2',
  'J3',
  'J6',
  'J7a',
  'J7b',
  'J9a',
  'J9b',
  'J9c',
  'J10a',
  'J10b',
] as const;

/** A question's key under Desk.jevRead.questions. */
export function judgeQuestionKey(questionId: string): string {
  if (questionId === 'J1') return 'kind';
  if (questionId === 'J2') return 'bank';
  if (questionId === 'J3') return 'doc';
  if (questionId === 'J10b') return 'urgency';
  return YES_NO_QUESTIONS[questionId] ?? 'other';
}

/**
 * Every threshold question with its stored values (none stored: both
 * null, the band is never given), plus any other stored question.
 */
export function thresholdRows(
  stored: readonly JudgeThreshold[]
): JudgeThreshold[] {
  const byId = new Map(stored.map((t) => [t.questionId, t]));
  const ids: string[] = [...JUDGE_THRESHOLD_QUESTIONS];
  for (const t of stored)
    if (!ids.includes(t.questionId)) ids.push(t.questionId);
  return ids
    .sort((a, b) => questionOrder(a) - questionOrder(b))
    .map(
      (id) =>
        byId.get(id) ?? {
          questionId: id,
          strong: null,
          possible: null,
          demotedAt: null,
        }
    );
}

export function judgmentWording(j: ShownJudgment): JudgmentWording {
  const a = j.answer;
  const q = j.questionId;
  if (q === 'J1')
    return KINDS.has(a)
      ? { question: 'kind', kind: 'key', key: `kind_${a}` }
      : { question: 'kind', kind: 'key', key: 'unknown' };
  if (q === 'J2')
    return a === 'none_stated'
      ? { question: 'bank', kind: 'key', key: 'noBank' }
      : { question: 'bank', kind: 'bank', code: a };
  if (q === 'J3')
    return a === 'other' || a === 'unreadable'
      ? { question: 'doc', kind: 'key', key: `doc_${a}` }
      : { question: 'doc', kind: 'doc', key: a };
  if (q === 'J10b')
    return {
      question: 'urgency',
      kind: 'key',
      key: URGENCY.has(a) ? `urgency_${a}` : 'unknown',
    };
  const yn = YES_NO_QUESTIONS[q];
  if (yn)
    return {
      question: yn,
      kind: 'key',
      key: a === 'yes' || a === 'no' ? a : 'unknown',
    };
  return { question: 'other', kind: 'key', key: 'unknown' };
}

// ---------- the Overview's Jev line ----------

/** One desk_judge_precision row: a (question, bank, band) tally. */
export interface JudgePrecisionRow {
  questionId: string;
  bankCode: string | null;
  band: JudgeBand;
  decided: number;
  correct: number;
}

const count = (v: unknown): number | null => {
  const n = numOrNull(v);
  return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
};

/**
 * desk_judge_precision's rows. Fails safe: a malformed row is dropped,
 * anything but an array reads as no rows.
 */
export function parseJudgePrecision(v: unknown): JudgePrecisionRow[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((row) => {
    const r = obj(row);
    const decided = count(r.decided);
    const correct = count(r.correct);
    if (typeof r.question_id !== 'string') return [];
    if (typeof r.band !== 'string' || !BANDS.has(r.band)) return [];
    if (r.bank_code !== null && typeof r.bank_code !== 'string') return [];
    if (decided === null || correct === null || correct > decided) return [];
    return [
      {
        questionId: r.question_id,
        bankCode: r.bank_code,
        band: r.band as JudgeBand,
        decided,
        correct,
      },
    ];
  });
}

/** Strong answers a person has decided, and how many matched; none: null. */
export function strongPrecision(
  rows: readonly JudgePrecisionRow[]
): { decided: number; correct: number } | null {
  let decided = 0;
  let correct = 0;
  for (const r of rows)
    if (r.band === 'strong') {
      decided += r.decided;
      correct += r.correct;
    }
  return decided > 0 ? { decided, correct } : null;
}

/** The banks Jev is on and in shadow for, by name; off banks omitted. */
export function jevBankModes(
  s: JudgeSettings,
  nameOf: (code: string) => string
): { on: string[]; shadow: string[] } {
  const named = (mode: JudgeMode) =>
    s.banks
      .filter((b) => b.mode === mode)
      .map((b) => nameOf(b.bankCode))
      .sort((a, b) => a.localeCompare(b));
  return { on: named('on'), shadow: named('shadow') };
}
