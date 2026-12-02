/**
 * Ported from wacrm module 022a (second brain): hybrid search. The query is
 * redacted (the same rules as ingest) and embedded; brain_search_candidates_v2
 * returns the role-visible, live, unmarked candidates with their cosine
 * similarity and keyword rank; each is scored
 *   s = COSINE_WEIGHT * cosine + KEYWORD_WEIGHT * kwRank   (both in [0, 1])
 *
 * Items can be replaced (a later stage move of a case, a later version of a
 * bank pin, or a staff mark), and the old wording often still matches the
 * query best while the current version does not. So the SQL also returns
 * each replacement the reader can see (`pulledFor` marks rows it added only
 * for that), and here every replaced candidate whose replacement is in the
 * set folds under its top-most current version (at most FOLD_HOPS hops, a
 * visited set against cycles). The current version ranks at the best score
 * in its group - surfacing it when only the old words matched is the biggest
 * single gain in the design this follows - and carries its older versions
 * (newest first, at most OLDER_VERSIONS_MAX) at REPLACED_WEIGHT of their own
 * score. A replaced item whose replacement the reader cannot see stays a
 * hit, marked replaced at REPLACED_WEIGHT, so they are still told. A pulled
 * row nothing folded under and below minScore is dropped: it was there only
 * to carry a hit. Hits at or above minScore are returned best first, at most
 * `limit` top-level hits.
 *
 * Each replaced hit (top-level or folded) is `undoable` when it carries an
 * active staff mark this reader may undo: one store.markState call with the
 * ids of every replaced hit, skipped when there are none or the store has
 * no markState (then every hit stays false).
 *
 * Every search writes one brain_audit row with sha256(redacted query) and the
 * top-level hit count - never the query text. Forgotten items are never
 * candidates. Server-only (node:crypto).
 */
import { createHash } from 'node:crypto';

import type {
  BrainCandidate,
  BrainFilters,
  BrainHit,
  BrainStore,
  Embedder,
  VectorIndex,
} from './ports';
import { brainRedact } from './redact';
import { tokens } from './embed';
import { BrainError } from './store';

export const COSINE_WEIGHT = 0.7;
export const KEYWORD_WEIGHT = 0.3;
export const SNIPPET_MAX = 240;
/** A replaced version scores this share of its own match. */
export const REPLACED_WEIGHT = 0.5;
/** Older versions kept under one hit. */
export const OLDER_VERSIONS_MAX = 3;
/** Replacement links followed from one candidate to its current version. */
const FOLD_HOPS = 5;

export interface SearchDeps {
  store: BrainStore;
  index: VectorIndex;
  embedder: Embedder;
}
export interface SearchInput {
  actorId: string;
  accountId: string;
  query: string;
  filters?: BrainFilters;
  /** Default 10, at most 50. */
  limit?: number;
  /** Default 0.15. */
  minScore?: number;
}

export const sha256Hex = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex');

/** <= SNIPPET_MAX chars of text around the first query token found (else its start). */
export function snippet(text: string, queryTokens: readonly string[]): string {
  if (text.length <= SNIPPET_MAX) return text;
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of queryTokens) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const start =
    at < 0 ? 0 : Math.max(0, Math.min(at - 60, text.length - SNIPPET_MAX));
  return text.slice(start, start + SNIPPET_MAX);
}

const baseScore = (c: BrainCandidate): number =>
  COSINE_WEIGHT * Math.max(c.cosine, 0) + KEYWORD_WEIGHT * c.kwRank;

/** The candidate `c` folds into directly: its visible replacement, if present. */
function replacementIn(
  c: BrainCandidate,
  byId: ReadonlyMap<string, BrainCandidate>
): BrainCandidate | undefined {
  return c.replacedAt !== null && c.replacedBy !== null
    ? byId.get(c.replacedBy)
    : undefined;
}

/**
 * The top-level item `c` folds under, or null when `c` is top-level itself
 * (current, its replacement unseen, or a chain that loops or runs past
 * FOLD_HOPS). Whatever it returns is top-level by the same rule.
 */
function foldRoot(
  c: BrainCandidate,
  byId: ReadonlyMap<string, BrainCandidate>
): string | null {
  const seen = new Set([c.itemId]);
  let cur = c;
  for (let hop = 0; hop < FOLD_HOPS; hop++) {
    const next = replacementIn(cur, byId);
    if (!next) return hop === 0 ? null : cur.itemId;
    if (seen.has(next.itemId)) return null;
    seen.add(next.itemId);
    cur = next;
  }
  return replacementIn(cur, byId) ? null : cur.itemId;
}

const byScore = (
  a: { c: BrainCandidate; score: number },
  b: { c: BrainCandidate; score: number }
): number =>
  b.score - a.score ||
  b.c.createdAt.getTime() - a.c.createdAt.getTime() ||
  (a.c.itemId < b.c.itemId ? -1 : 1);

const newestFirst = (a: BrainCandidate, b: BrainCandidate): number =>
  b.createdAt.getTime() - a.createdAt.getTime() ||
  (a.itemId < b.itemId ? -1 : 1);

/** Sets `undoable` on every replaced hit (and folded version) the reader may un-mark. */
async function markUndoable(
  store: BrainStore,
  input: SearchInput,
  hits: readonly BrainHit[]
): Promise<void> {
  if (!store.markState) return;
  const replaced = hits
    .flatMap((h) => [h, ...h.olderVersions])
    .filter((h) => h.status === 'replaced');
  if (replaced.length === 0) return;
  let state: Awaited<ReturnType<NonNullable<BrainStore['markState']>>>;
  try {
    state = await store.markState(input.actorId, input.accountId, [
      ...new Set(replaced.map((h) => h.itemId)),
    ]);
  } catch (err) {
    // Undo is an extra: a failing mark-state read leaves every hit not
    // undoable and search answers (and audits) as usual. The RPC name and
    // code only, never a message.
    if (err instanceof BrainError)
      console.error('[brain] markState failure:', err.fn, err.code);
    else
      console.error(
        '[brain] markState failure:',
        err instanceof Error ? err.name : typeof err
      );
    return;
  }
  for (const h of replaced) h.undoable = state.get(h.itemId)?.canUndo === true;
}

export async function searchBrain(
  deps: SearchDeps,
  input: SearchInput
): Promise<BrainHit[]> {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 10), 1), 50);
  const minScore = input.minScore ?? 0.15;
  const red = brainRedact(input.query);
  const query = red.ok ? red.text : '';
  let hits: BrainHit[] = [];
  if (query.trim() !== '') {
    const [vector = []] = await deps.embedder.embed([query]);
    const cands = await deps.index.candidates({
      actorId: input.actorId,
      accountId: input.accountId,
      queryText: query,
      vector,
      model: deps.embedder.model,
      filters: input.filters,
      limit: limit * 5,
    });
    const qt = tokens(query);
    const byId = new Map(cands.map((c) => [c.itemId, c]));
    const folded = new Map<string, BrainCandidate[]>();
    const tops: BrainCandidate[] = [];
    for (const c of cands) {
      const root = foldRoot(c, byId);
      if (root === null) tops.push(c);
      else folded.set(root, [...(folded.get(root) ?? []), c]);
    }
    const toHit = (
      c: BrainCandidate,
      score: number,
      olderVersions: BrainHit[]
    ): BrainHit => ({
      itemId: c.itemId,
      snippet: snippet(c.text, qt),
      sourceKind: c.sourceKind,
      caseId: c.caseId,
      score,
      aiGenerated: c.aiGenerated,
      citation: { kind: c.sourceKind, id: c.sourceId },
      status: c.replacedAt === null ? 'current' : 'replaced',
      replacedAt: c.replacedAt === null ? null : c.replacedAt.toISOString(),
      olderVersions,
      undoable: false,
    });
    // A pulled row with nothing folded under it scores only its own match,
    // so the minScore filter drops it unless it matches on its own; a pulled
    // row that is itself folded carries the hit it was pulled for, so it
    // stays as an older version.
    hits = tops
      .map((c) => {
        const group = folded.get(c.itemId) ?? [];
        const best = Math.max(baseScore(c), ...group.map(baseScore));
        return {
          c,
          group,
          score: c.replacedAt === null ? best : best * REPLACED_WEIGHT,
        };
      })
      .filter((x) => x.score >= minScore && x.c.text !== '')
      .sort(byScore)
      .slice(0, limit)
      .map(({ c, group, score }) =>
        toHit(
          c,
          score,
          group
            .filter((o) => o.text !== '')
            .sort(newestFirst)
            .slice(0, OLDER_VERSIONS_MAX)
            .map((o) => toHit(o, baseScore(o) * REPLACED_WEIGHT, []))
        )
      );
  }
  await markUndoable(deps.store, input, hits);
  await deps.store.audit(
    input.accountId,
    input.actorId,
    sha256Hex(query),
    hits.length
  );
  return hits;
}
