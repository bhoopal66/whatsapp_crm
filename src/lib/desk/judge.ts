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
