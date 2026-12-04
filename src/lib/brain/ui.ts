/**
 * The Brain search page's pure parts (package 022e): query validation,
 * the answer parser, case links and the remember box's case choices.
 * Dependency-free on purpose: a client component imports it, and every
 * other module under lib/brain pulls in the service role or node:crypto.
 * The server re-checks every rule.
 */
import type { BrainSourceKind } from './ports';

export const BRAIN_QUERY_MIN = 2;
export const BRAIN_QUERY_MAX = 300;
/** `POST /api/brain/remember` takes 1-4000 characters. */
export const BRAIN_REMEMBER_MAX = 4000;

/** Mirrors `BRAIN_SOURCE_KINDS` (ports.ts, type-only for the client). */
export const BRAIN_UI_SOURCE_KINDS: readonly BrainSourceKind[] = [
  'message',
  'note',
  'timeline',
  'pinned',
  'discussion',
  'remember',
  'page',
];

/** One search hit as the page shows it; the score is never shown. */
export interface BrainUiHit {
  itemId: string;
  snippet: string;
  sourceKind: BrainSourceKind;
  caseId: string | null;
  aiGenerated: boolean;
  /** 'replaced': a newer version supersedes it (maybe one the reader can't see). */
  status: 'current' | 'replaced';
  /** ISO time it was replaced; null unless status is 'replaced'. */
  replacedAt: string | null;
  /** Older, replaced versions folded under a current hit, newest first. */
  olderVersions: BrainUiHit[];
  /** A staff mark replaced it and this reader may undo that mark; only ever on a replaced hit. */
  undoable: boolean;
}

/** The API folds at most this many older versions under a hit. */
export const BRAIN_OLDER_VERSIONS_MAX = 3;

/** null when the query may be sent; the API allows 1-300, the page asks for 2. */
export function queryProblem(query: string): 'short' | 'long' | null {
  const q = query.trim();
  if (q.length < BRAIN_QUERY_MIN) return 'short';
  if (q.length > BRAIN_QUERY_MAX) return 'long';
  return null;
}

/** Citation link of a hit: its case page; a workspace item has none. */
export function hitHref(hit: Pick<BrainUiHit, 'caseId'>): string | null {
  return hit.caseId === null
    ? null
    : `/cases/${encodeURIComponent(hit.caseId)}`;
}

/** Cases the remember box can attach to: the scoped case first, then the hits' cases, distinct. */
export function rememberCaseOptions(
  hits: readonly Pick<BrainUiHit, 'caseId'>[],
  scopedCaseId?: string | null
): string[] {
  const out: string[] = scopedCaseId ? [scopedCaseId] : [];
  for (const h of hits)
    if (h.caseId !== null && !out.includes(h.caseId)) out.push(h.caseId);
  return out;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `?case=` scope, only when it is a UUID (the API refuses anything else). */
export function parseCaseScope(
  value: string | null | undefined
): string | null {
  const v = value?.trim() ?? '';
  return UUID_RE.test(v) ? v : null;
}

function parseHit(raw: unknown, nested: boolean): BrainUiHit | null {
  if (!raw || typeof raw !== 'object') return null;
  const h = raw as Record<string, unknown>;
  if (
    typeof h.itemId !== 'string' ||
    typeof h.snippet !== 'string' ||
    !BRAIN_UI_SOURCE_KINDS.includes(h.sourceKind as BrainSourceKind) ||
    !(h.caseId === null || typeof h.caseId === 'string')
  )
    return null;
  const olderVersions: BrainUiHit[] = [];
  // One level only: a nested hit's own olderVersions is ignored.
  if (!nested && Array.isArray(h.olderVersions)) {
    for (const o of h.olderVersions) {
      if (olderVersions.length >= BRAIN_OLDER_VERSIONS_MAX) break;
      const hit = parseHit(o, true);
      if (hit !== null) olderVersions.push(hit);
    }
  }
  const status = h.status === 'replaced' ? 'replaced' : 'current';
  return {
    itemId: h.itemId,
    snippet: h.snippet,
    sourceKind: h.sourceKind as BrainSourceKind,
    caseId: h.caseId,
    aiGenerated: h.aiGenerated === true,
    status,
    replacedAt: typeof h.replacedAt === 'string' ? h.replacedAt : null,
    olderVersions,
    // Only a replaced hit has a mark to undo, whatever the flag says.
    undoable: status === 'replaced' && h.undoable === true,
  };
}

/** `{hits: [...]}` from `POST /api/brain/search` -> hits, or null on a bad shape. Bad rows are dropped. */
export function parseSearchHits(body: unknown): BrainUiHit[] | null {
  const hits =
    body && typeof body === 'object'
      ? (body as Record<string, unknown>).hits
      : null;
  if (!Array.isArray(hits)) return null;
  const out: BrainUiHit[] = [];
  for (const raw of hits) {
    const hit = parseHit(raw, false);
    if (hit !== null) out.push(hit);
  }
  return out;
}

/** True when an API answer is the "brain is switched off" refusal. */
export function isBrainDisabled(status: number, body: unknown): boolean {
  return (
    status === 403 &&
    !!body &&
    typeof body === 'object' &&
    (body as Record<string, unknown>).error === 'brain_disabled'
  );
}

/** A current hit can be marked outdated or replaced; a replaced one can't. */
export function canMarkOutdated(hit: Pick<BrainUiHit, 'status'>): boolean {
  return hit.status === 'current';
}

/**
 * The case a replacement note is stored in: always the old hit's case
 * (null for a workspace item), so the case team sees the new version.
 * The replace form offers no other choice.
 */
export function replaceCaseFor(hit: Pick<BrainUiHit, 'caseId'>): string | null {
  return hit.caseId;
}

function record(body: unknown): Record<string, unknown> | null {
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

/** `{changed}` from `POST /api/brain/replaced` (and `/undo`), or null on a bad shape. */
export function parseReplaceAnswer(body: unknown): { changed: boolean } | null {
  const b = record(body);
  return b !== null && typeof b.changed === 'boolean'
    ? { changed: b.changed }
    : null;
}

export interface BrainRememberAnswer {
  itemIds: string[];
  duplicate: boolean;
  /** null when no replacement was asked for (or an older server). */
  replaced: boolean | null;
  /** The code of why the old item couldn't be marked; null otherwise. */
  replaceError: string | null;
}

/** The 201 body of `POST /api/brain/remember`, or null on a bad shape. */
export function parseRememberAnswer(body: unknown): BrainRememberAnswer | null {
  const b = record(body);
  if (b === null || !Array.isArray(b.itemIds)) return null;
  return {
    itemIds: b.itemIds.filter((id): id is string => typeof id === 'string'),
    duplicate: b.duplicate === true,
    replaced: typeof b.replaced === 'boolean' ? b.replaced : null,
    replaceError: typeof b.replaceError === 'string' ? b.replaceError : null,
  };
}

/** Message key of a refused mark / undo / replacement; 'failed' is the generic one. */
export type BrainReplaceProblem =
  | 'notFound'
  | 'notAllowed'
  | 'targetReplaced'
  | 'alreadyReplaced'
  | 'duplicateNote'
  | 'scopeInvalid'
  | 'rateLimited'
  | 'failed';

const REPLACE_ERROR_KEYS: Record<string, BrainReplaceProblem> = {
  ITEM_NOT_FOUND: 'notFound',
  NOT_ALLOWED: 'notAllowed',
  TARGET_REPLACED: 'targetReplaced',
  ALREADY_REPLACED: 'alreadyReplaced',
  DUPLICATE_NOTE: 'duplicateNote',
  SCOPE_INVALID: 'scopeInvalid',
};

/** An error code (an `{error}` value or a remember answer's `replaceError`) -> its message key. */
export function replaceErrorKey(code: unknown): BrainReplaceProblem {
  return typeof code === 'string' && Object.hasOwn(REPLACE_ERROR_KEYS, code)
    ? REPLACE_ERROR_KEYS[code]
    : 'failed';
}

/** A refused answer from the replaced / undo / remember routes -> its message key. */
export function replaceProblem(
  status: number,
  body: unknown
): BrainReplaceProblem {
  if (status === 429) return 'rateLimited';
  return replaceErrorKey(record(body)?.error);
}
