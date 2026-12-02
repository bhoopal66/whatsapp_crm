/**
 * Ported from wacrm module 022a (second brain), reference package 2026-11.
 * The ports of an account-scoped, role-filtered searchable knowledge store
 * for staff. Text is redacted (redact.ts) and chunked (chunk.ts) BEFORE it
 * reaches a store; the store keeps only redacted chunks, their embeddings,
 * contact marks and a search audit that holds a query hash, never the query.
 *
 * Identity: `accountId` is the workspace (accounts.id) and `actorId` an auth
 * user id. A system writer has `actorId: null` and a `systemLabel` such as
 * 'system:inbound' (SYSTEM_LABEL_RE).
 */

export type BrainSourceKind =
  | 'message'
  | 'note'
  | 'timeline'
  | 'pinned'
  | 'discussion'
  | 'remember'
  | 'page';
export const BRAIN_SOURCE_KINDS: readonly BrainSourceKind[] = [
  'message',
  'note',
  'timeline',
  'pinned',
  'discussion',
  'remember',
  'page',
];

/** The roles an item may be restricted to (case roles; no 'it'). */
export type BrainRestrictedRole =
  'agent' | 'coordinator' | 'team_lead' | 'admin' | 'super_admin';
export const BRAIN_RESTRICTED_ROLES: readonly BrainRestrictedRole[] = [
  'agent',
  'coordinator',
  'team_lead',
  'admin',
  'super_admin',
];

/** A system writer's label: 'system:inbound', 'system:retention', ... */
export const SYSTEM_LABEL_RE = /^system:[a-z_]+$/;
export const isSystemLabel = (s: string): boolean => SYSTEM_LABEL_RE.test(s);

/** Who writes: a person (`actorId`) or the system (`actorId: null` + label). */
export interface BrainWriter {
  actorId: string | null;
  systemLabel?: string | null;
}

/**
 * 387: the slot an item states the current value of (`stage:<case>`,
 * `pin:<bank>:<kind>`) and when it was stated. A later item in the same
 * slot replaces it; SQL works that out at read time. Built by subject.ts.
 */
export interface BrainSubject {
  key: string;
  at: Date;
}

/** One redacted chunk to store. */
export interface BrainItemInput {
  accountId: string;
  sourceKind: BrainSourceKind;
  sourceId: string;
  caseId?: string | null;
  contactId?: string | null;
  bankCode?: string | null;
  /** Already redacted, 1..800 chars. */
  text: string;
  aiGenerated?: boolean;
  restrictedRole?: BrainRestrictedRole | null;
  createdBy?: string | null;
  systemLabel?: string | null;
  /** 387: absent or null stores the item in no slot. */
  subject?: BrainSubject | null;
}

export interface BrainFilters {
  caseId?: string | null;
  contactId?: string | null;
  bankCode?: string | null;
}

/**
 * A role-visible candidate with its cosine similarity to the query vector and
 * its keyword rank (both 0..1), and whether a later item replaced it.
 */
export interface BrainCandidate {
  itemId: string;
  sourceKind: BrainSourceKind;
  sourceId: string;
  caseId: string | null;
  contactId: string | null;
  bankCode: string | null;
  text: string;
  aiGenerated: boolean;
  createdAt: Date;
  cosine: number;
  kwRank: number;
  /** When a later item (or a staff mark) replaced this one; null while current. */
  replacedAt: Date | null;
  /**
   * The current version, only when the reader can see it (else null even if
   * replaced). When set, that item is in the same candidate set.
   */
  replacedBy: string | null;
  /** Set on rows added only because they replace a hit: that hit's item id. */
  pulledFor: string | null;
}

export interface BrainCitation {
  kind: BrainSourceKind;
  id: string;
}

export interface BrainHit {
  itemId: string;
  snippet: string;
  sourceKind: BrainSourceKind;
  caseId: string | null;
  score: number;
  aiGenerated: boolean;
  citation: BrainCitation;
  /** 'replaced' when a later item replaced this one (search.ts folds it). */
  status: 'current' | 'replaced';
  /** ISO time it was replaced; null while current. */
  replacedAt: string | null;
  /** Replaced versions folded under this hit, newest first; [] on a nested hit. */
  olderVersions: BrainHit[];
  /**
   * 387: a replaced hit whose active staff mark this reader may undo (its
   * marker, or an admin). False for current hits and slot replacements.
   */
  undoable: boolean;
}

/** Text -> vector. `model` names the vector space; vectors of different models are never compared. */
export interface Embedder {
  readonly model: string;
  readonly dim: number;
  embed(texts: readonly string[]): Promise<number[][]>;
}

export interface VectorQuery {
  actorId: string;
  accountId: string;
  queryText: string;
  vector: readonly number[];
  model: string;
  filters?: BrainFilters;
  limit: number;
}

/** Stores vectors per item and returns role-visible candidates ranked by similarity (and keyword rank). */
export interface VectorIndex {
  put(
    accountId: string,
    itemId: string,
    model: string,
    vector: readonly number[]
  ): Promise<void>;
  candidates(q: VectorQuery): Promise<BrainCandidate[]>;
}

export type ForgetScope =
  { itemId: string } | { contactId: string } | { olderThan: Date };

export type ContactMarkKind = 'opt_out' | 'deletion';

/** 387: whether an item carries an active staff mark, and whether the reader may undo it. */
export interface BrainMarkState {
  marked: boolean;
  canUndo: boolean;
}

export interface BrainStore {
  /** The item id (new or existing), or null when nothing was stored (forgotten chunk, marked contact, brain off). */
  upsert(item: BrainItemInput): Promise<string | null>;
  /** Whether this exact chunk is already stored and live under its source (optional: only Remember asks). */
  isLive?(item: BrainItemInput): Promise<boolean>;
  forget(
    by: BrainWriter,
    accountId: string,
    scope: ForgetScope,
    reason: string
  ): Promise<number>;
  markContact(
    actorId: string | null,
    accountId: string,
    contactId: string,
    kind: ContactMarkKind
  ): Promise<void>;
  audit(
    accountId: string,
    actorId: string,
    querySha256: string,
    resultCount: number
  ): Promise<void>;
  /**
   * 387: marks `oldId` replaced (by `newId`, or by nothing stored); false
   * when the same mark is already active. Optional: only the mark routes
   * and search ask, so older fakes still fit.
   */
  markReplaced?(
    actorId: string,
    accountId: string,
    oldId: string,
    newId: string | null
  ): Promise<boolean>;
  /** 387: undoes `oldId`'s active staff mark; false when there is none. */
  unmarkReplaced?(
    actorId: string,
    accountId: string,
    oldId: string
  ): Promise<boolean>;
  /** 387: the mark state of each given item the actor can read; unreadable ids are absent. */
  markState?(
    actorId: string,
    accountId: string,
    ids: readonly string[]
  ): Promise<Map<string, BrainMarkState>>;
}
