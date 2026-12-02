/**
 * The sorting queue's side of Jev (the judgment layer, src/lib/judge): the
 * answer shape the route sends (a client-safe copy: no server imports), a
 * tolerant parser, and the pure mapping to what the screen shows. Jev only
 * suggests. Nothing here selects a case, a kind or a document type: the
 * screen offers them as buttons a person presses.
 */

import type { CaseSuggestion } from './sorting';

export type ShownBand = 'strong' | 'possible';

export type JudgeFlagCode =
  | 'company_differs'
  | 'not_requested_doc'
  | 'illegible'
  | 'incomplete'
  | 'possible_rescan'
  | 'info_needs_action';

export interface JudgeSuggestions {
  readsAs: { line: string; text: string; band: ShownBand } | null;
  kind: { value: string; band: ShownBand } | null;
  bank: { code: string; name: string; band: ShownBand } | null;
  docType: { docKey: string; label: string; band: ShownBand } | null;
  companyInFile: { value: string; band: ShownBand } | null;
  cases: {
    close: boolean;
    candidates: {
      caseId: string;
      caseNumber: string | null;
      bankCode: string;
      band: ShownBand | null;
      reason: string;
    }[];
  };
  flags: { code: JudgeFlagCode; band: ShownBand; level: number | null }[];
}

export type JudgeResult =
  { status: 'none' } | { status: 'live'; suggestions: JudgeSuggestions };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const band = (v: unknown): ShownBand | null =>
  v === 'strong' || v === 'possible' ? v : null;
const FLAGS: readonly string[] = [
  'company_differs',
  'not_requested_doc',
  'illegible',
  'incomplete',
  'possible_rescan',
  'info_needs_action',
];

function pair<T extends Obj>(
  v: unknown,
  pick: (o: Obj) => T | null
): (T & { band: ShownBand }) | null {
  const o = obj(v);
  const b = band(o?.band);
  if (!o || !b) return null;
  const x = pick(o);
  return x ? { ...x, band: b } : null;
}

/** The route's body for a 200; anything but a live answer is "show nothing". */
export function parseJudgeResponse(json: unknown): JudgeResult {
  const root = obj(json);
  if (!root || root.status !== 'live') return { status: 'none' };
  const s = obj(root.suggestions);
  if (!s) return { status: 'none' };
  const reads = pair(s.readsAs, (o) => {
    const line = str(o.line);
    const text = str(o.text);
    return line && text ? { line, text } : null;
  });
  const casesObj = obj(s.cases);
  const candidates = (
    Array.isArray(casesObj?.candidates) ? casesObj.candidates : []
  ).flatMap((c) => {
    const o = obj(c);
    const caseId = str(o?.caseId);
    if (!o || !caseId) return [];
    return [
      {
        caseId,
        caseNumber: str(o.caseNumber),
        bankCode: str(o.bankCode) ?? '',
        band: band(o.band),
        reason: str(o.reason) ?? '',
      },
    ];
  });
  const flags = (Array.isArray(s.flags) ? s.flags : []).flatMap((f) => {
    const o = obj(f);
    const code = str(o?.code);
    const b = band(o?.band);
    if (!o || !code || !FLAGS.includes(code) || !b) return [];
    return [
      {
        code: code as JudgeFlagCode,
        band: b,
        level: typeof o.level === 'number' ? o.level : null,
      },
    ];
  });
  return {
    status: 'live',
    suggestions: {
      readsAs: reads,
      kind: pair(s.kind, (o) => {
        const value = str(o.value);
        return value ? { value } : null;
      }),
      bank: pair(s.bank, (o) => {
        const code = str(o.code);
        return code ? { code, name: str(o.name) ?? code } : null;
      }),
      docType: pair(s.docType, (o) => {
        const docKey = str(o.docKey);
        return docKey ? { docKey, label: str(o.label) ?? docKey } : null;
      }),
      companyInFile: pair(s.companyInFile, (o) => {
        const value = str(o.value);
        return value ? { value } : null;
      }),
      cases: { close: casesObj?.close === true, candidates },
      flags,
    },
  };
}

/**
 * The case list: only candidates Jev put in a band, each with its reason.
 * `suggestedCaseId` is deliberately ignored: nothing is ever pre-selected,
 * and a close call lists both with the same standing.
 */
export function toCaseSuggestions(s: JudgeSuggestions): CaseSuggestion[] {
  return s.cases.candidates.flatMap((c) =>
    c.band
      ? [
          {
            caseId: c.caseId,
            label: c.caseNumber ?? c.caseId,
            band: c.band,
            reason: c.reason,
            caseNumber: c.caseNumber,
            bankCode: c.bankCode || undefined,
          },
        ]
      : []
  );
}

/**
 * The Tray tab's badges (migration 250): for each candidate case Jev put in
 * a band, its band and reason, keyed by case id. The tray's own list keeps
 * its order and nothing in it is selected; `suggestedCaseId` is ignored
 * here too, and a close call gives both cases the same standing.
 */
export function trayCaseBadges(
  s: JudgeSuggestions | null
): ReadonlyMap<string, { band: ShownBand; reason: string }> {
  const out = new Map<string, { band: ShownBand; reason: string }>();
  if (!s) return out;
  for (const c of toCaseSuggestions(s))
    out.set(c.caseId, { band: c.band, reason: c.reason });
  return out;
}

/** Kinds a person may adopt from Jev (not_case_related is only a word). */
export const ADOPTABLE_KINDS = ['new_case', 'pending_doc', 'info'] as const;
export type AdoptableKind = (typeof ADOPTABLE_KINDS)[number];

export function adoptableKind(
  v: string | null | undefined
): AdoptableKind | null {
  return (ADOPTABLE_KINDS as readonly string[]).includes(v ?? '')
    ? (v as AdoptableKind)
    : null;
}

export interface PrecisionRow {
  strongTotal: number;
  strongCorrect: number;
  precision: number | null;
  demoted: boolean;
}

/** The team-lead overview line: precision over every row, and how many bands are demoted. */
export function precisionSummary(rows: readonly PrecisionRow[]): {
  total: number;
  correct: number;
  percent: number | null;
  demoted: number;
} {
  let total = 0;
  let correct = 0;
  let demoted = 0;
  for (const r of rows) {
    total += r.strongTotal;
    correct += r.strongCorrect;
    if (r.demoted) demoted += 1;
  }
  return {
    total,
    correct,
    percent: total > 0 ? Math.round((correct / total) * 1000) / 10 : null,
    demoted,
  };
}

export function parsePrecision(json: unknown): PrecisionRow[] {
  const rows = obj(json)?.rows;
  return (Array.isArray(rows) ? rows : []).flatMap((r) => {
    const o = obj(r);
    if (!o) return [];
    return [
      {
        strongTotal: Number(o.strongTotal) || 0,
        strongCorrect: Number(o.strongCorrect) || 0,
        precision: typeof o.precision === 'number' ? o.precision : null,
        demoted: o.demoted === true,
      },
    ];
  });
}
