/**
 * The trial's figures, worked out from its rows. Pure and safe for the
 * browser.
 */
import { estimateCost, speechCostUsd, type CostEstimate } from './prices';
import {
  CALL_ERRORS,
  FINAL_ERRORS,
  VERDICTS,
  type CallError,
  type TrialPerson,
  type TrialRow,
  type TrialVolume,
  type Verdict,
} from './types';

export interface TrialTotals {
  calls: number;
  done: number;
  failed: number;
  /** Waiting or in work. */
  open: number;
  /** Minutes of audio written down, as billed. */
  audioMinutes: number;
  speechUsd: number;
  analysisUsd: number;
  totalUsd: number;
  /** Per call analysed to the end; null before the first. */
  usdPerCall: number | null;
  usdPerMinute: number | null;
  /** Seconds Together took for one call, both steps; null before. */
  secondsPerCall: number | null;
  /** Our people's average score out of 10; null with no score. */
  score: number | null;
}

const sum = (rows: readonly TrialRow[], of: (r: TrialRow) => number) =>
  rows.reduce((n, r) => n + of(r), 0);

const mean = (values: readonly number[]): number | null =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

export function trialTotals(rows: readonly TrialRow[]): TrialTotals {
  const done = rows.filter((r) => r.status === 'done');
  const failed = rows.filter((r) => r.status === 'failed').length;
  const audioMinutes = sum(rows, (r) => r.audioSeconds ?? 0) / 60;
  const speechUsd = sum(rows, (r) => r.speechUsd);
  const analysisUsd = sum(rows, (r) => r.analysisUsd);
  const totalUsd = speechUsd + analysisUsd;
  return {
    calls: rows.length,
    done: done.length,
    failed,
    open: rows.length - done.length - failed,
    audioMinutes,
    speechUsd,
    analysisUsd,
    totalUsd,
    usdPerCall: done.length ? totalUsd / done.length : null,
    usdPerMinute: audioMinutes > 0 ? totalUsd / audioMinutes : null,
    secondsPerCall: mean(
      done.map((r) => ((r.speechMs ?? 0) + (r.analysisMs ?? 0)) / 1000)
    ),
    score: mean(done.flatMap((r) => (r.score === null ? [] : [r.score]))),
  };
}

export interface PersonResult extends TrialTotals {
  id: string;
  name: string;
}

/** Each person in the trial, by name. */
export function byPerson(
  rows: readonly TrialRow[],
  people: readonly TrialPerson[]
): PersonResult[] {
  const names = new Map(people.map((p) => [p.id, p.name]));
  return [...new Set(rows.map((r) => r.userId))]
    .map((id) => ({
      id,
      name: names.get(id) ?? '',
      ...trialTotals(rows.filter((r) => r.userId === id)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Languages the speech model heard, most calls first; null = not named. */
export function languagesHeard(
  rows: readonly TrialRow[]
): { code: string | null; calls: number }[] {
  const counts = new Map<string | null, number>();
  for (const r of rows)
    if (r.audioSeconds !== null)
      counts.set(r.language, (counts.get(r.language) ?? 0) + 1);
  return [...counts]
    .map(([code, calls]) => ({ code, calls }))
    .sort(
      (a, b) =>
        b.calls - a.calls ||
        Number(a.code === null) - Number(b.code === null) ||
        (a.code ?? '').localeCompare(b.code ?? '')
    );
}

/** How the admins judged the text of the calls they listened to. */
export function verdictCounts(
  rows: readonly TrialRow[]
): Record<Verdict, number> & { judged: number } {
  const n = { good: 0, partly: 0, poor: 0, judged: 0 };
  for (const v of VERDICTS) n[v] = rows.filter((r) => r.verdict === v).length;
  n.judged = n.good + n.partly + n.poor;
  return n;
}

export interface Failure {
  error: CallError;
  calls: number;
}

/** Why calls were given up, most calls first. */
export function failuresOf(rows: readonly TrialRow[]): Failure[] {
  return CALL_ERRORS.map((error) => ({
    error,
    calls: rows.filter((r) => r.status === 'failed' && r.error === error)
      .length,
  }))
    .filter((f) => f.calls > 0)
    .sort((a, b) => b.calls - a.calls);
}

/** Whether trying the failed calls once more can change anything. */
export const worthRetrying = (failures: readonly Failure[]): boolean =>
  failures.some(
    (f) => !(FINAL_ERRORS as readonly CallError[]).includes(f.error)
  );

/** The two people to offer first: those in the trial already, then those
 *  with the most recorded calls. Nobody who left. */
export function suggestedPeople(
  people: readonly TrialPerson[],
  rows: readonly TrialRow[]
): string[] {
  const inTrial = (id: string) => rows.filter((r) => r.userId === id).length;
  return pickable(people)
    .map((p) => ({ ...p, trial: inTrial(p.id) }))
    .sort((a, b) => b.trial - a.trial || b.calls - a.calls)
    .slice(0, 2)
    .map((p) => p.id);
}

/** Who can be picked: still here, named, with recorded calls. */
export const pickable = (people: readonly TrialPerson[]): TrialPerson[] =>
  people.filter((p) => !p.left && p.name !== '' && p.calls > 0);

/** A changed row in its place. */
export const putRow = (rows: readonly TrialRow[], row: TrialRow): TrialRow[] =>
  rows.map((r) => (r.callId === row.callId ? row : r));

/** What one analysis cost on average, for estimates; null before the first. */
export function measuredAnalysis(
  rows: readonly TrialRow[]
): { calls: number; analysisUsd: number } | null {
  const done = rows.filter((r) => r.status === 'done');
  return done.length
    ? { calls: done.length, analysisUsd: sum(done, (r) => r.analysisUsd) }
    : null;
}

export interface Projection extends CostEstimate {
  calls: number;
  minutes: number;
  /** From the trial's own calls, not from the guess. */
  measured: boolean;
}

/** What a month like the last 30 days would cost with every call in it. */
export function monthlyProjection(
  volume: Pick<TrialVolume, 'calls' | 'seconds'>,
  rows: readonly TrialRow[]
): Projection {
  const measured = measuredAnalysis(rows);
  return {
    calls: volume.calls,
    minutes: volume.seconds / 60,
    measured: measured !== null,
    ...estimateCost(volume.calls, volume.seconds, measured),
    speechUsd: speechCostUsd(volume.seconds),
  };
}
