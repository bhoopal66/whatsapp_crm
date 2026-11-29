/**
 * "Ready check" for a case (case desk spec 8.x): is the case ready for
 * submission, in plain words, and who signed it off. Pure and
 * browser-safe: the route (`/api/cases/[id]/ready`) supplies 181's own
 * answer (`case_file_ready`, the spec rows and every file), this file
 * only reads it.
 *
 * - The verdict never second-guesses SQL: a case is `not_ready` while
 *   `case_file_ready` is false. When SQL says ready, passed files whose
 *   expiry date is past or inside the spec's `min_valid_days` turn the
 *   verdict into `attention` (the coordinator decides).
 * - A sign-off is an ordinary case note (no table): its body starts with
 *   `SIGN_OFF_PREFIX` and the note has a person as author. Nothing is
 *   sent and no stage moves.
 */
import {
  buildCaseFilesView,
  parseCaseFiles,
  type CaseFileCheck,
  type CaseFilesData,
  type CaseFileView,
} from '@/lib/case-files/view';

import type { CaseRole } from './types';

export const SIGN_OFF_PREFIX = 'Ready for submission - signed off by ';

/** Who may sign a case off: owner, admin, team lead, the named coordinator. */
const SIGN_OFF_ROLES: readonly CaseRole[] = [
  'super_admin',
  'admin',
  'team_lead',
  'coordinator',
];

export function canSignOffCase(role: CaseRole | null): boolean {
  return role !== null && SIGN_OFF_ROLES.includes(role);
}

const NAME_MAX = 120;

/** One line, no control characters, capped; an empty name is "a team member". */
export function signOffName(raw: string | null | undefined): string {
  const name = (raw ?? '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .slice(0, NAME_MAX)
    .trim();
  return name === '' ? 'a team member' : name;
}

export function signOffBody(name: string | null | undefined): string {
  return `${SIGN_OFF_PREFIX}${signOffName(name)}`;
}

export interface SignOff {
  noteId: string;
  name: string;
  /** ISO time the note was written. */
  at: string;
}

interface NoteLike {
  id: string;
  authorId: string | null;
  systemAuthor: string | null;
  body: string;
  createdAt: Date | string;
}

/** The sign-off a note records, or null for any other note. */
export function parseSignOff(note: NoteLike): SignOff | null {
  // A system note (rules, files) is never a person's sign-off.
  if (note.authorId === null || note.systemAuthor !== null) return null;
  if (!note.body.startsWith(SIGN_OFF_PREFIX)) return null;
  const name = note.body.slice(SIGN_OFF_PREFIX.length).trim();
  if (name === '' || name.includes('\n')) return null;
  const at = new Date(note.createdAt);
  if (Number.isNaN(at.getTime())) return null;
  return { noteId: note.id, name, at: at.toISOString() };
}

/** The newest sign-off among a case's notes, or null. */
export function latestSignOff(notes: readonly NoteLike[]): SignOff | null {
  let best: SignOff | null = null;
  for (const n of notes) {
    const s = parseSignOff(n);
    if (s && (best === null || s.at > best.at)) best = s;
  }
  return best;
}

/** Whole days from `today` to `expiresOn` (both YYYY-MM-DD); negative once past. */
export function daysUntil(expiresOn: string, today: string): number {
  const a = Date.parse(`${today}T00:00:00Z`);
  const b = Date.parse(`${expiresOn}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
  return Math.round((b - a) / 86_400_000);
}

export type ExpiryFlag =
  | { kind: 'expired'; days: number }
  | { kind: 'short'; days: number; min: number };

/**
 * The flag a document's expiry date earns: expired, or fewer days left
 * than the spec asks for (`minValidDays`). Null when fine or unknown.
 */
export function expiryFlag(
  expiresOn: string | null,
  minValidDays: number | null,
  today: string
): ExpiryFlag | null {
  if (!expiresOn) return null;
  const left = daysUntil(expiresOn, today);
  if (!Number.isFinite(left)) return null;
  if (left < 0) return { kind: 'expired', days: -left };
  if (minValidDays !== null && left < minValidDays)
    return { kind: 'short', days: left, min: minValidDays };
  return null;
}

export type ReadyIssueKind =
  'missing' | 'checking' | 'failed' | 'expired' | 'short_validity';

export interface ReadyIssue {
  docKey: string;
  kind: ReadyIssueKind;
  /** The failed checks of a `failed` document. */
  failures: CaseFileCheck[];
  expiresOn: string | null;
  /** Days left for `short_validity` (0 or more); negative for `expired`. */
  daysLeft: number | null;
  minValidDays: number | null;
}

export type ReadyVerdict = 'no_spec' | 'not_ready' | 'attention' | 'ready';

export interface ReadyCheck {
  verdict: ReadyVerdict;
  required: number;
  passed: number;
  issues: ReadyIssue[];
}

/**
 * Reads the case's files against its spec. `today` is YYYY-MM-DD.
 * Only required documents count; optional ones never block.
 */
export function buildReadyCheck(
  data: CaseFilesData,
  today: string
): ReadyCheck {
  const view = buildCaseFilesView(data);
  const required = view.rows.filter((r) => r.spec.required);
  const issues: ReadyIssue[] = [];
  let passed = 0;
  for (const row of required) {
    const base = {
      docKey: row.spec.docKey,
      failures: row.failures,
      expiresOn: null,
      daysLeft: null,
      minValidDays: row.spec.minValidDays,
    } as const;
    if (row.chip === 'missing') {
      issues.push({ ...base, kind: 'missing' });
    } else if (row.chip === 'checking') {
      issues.push({ ...base, kind: 'checking' });
    } else if (row.chip === 'failed') {
      issues.push({ ...base, kind: 'failed' });
    } else {
      passed += 1;
      const expiresOn = row.current?.expiresOn ?? null;
      if (expiresOn) {
        const left = daysUntil(expiresOn, today);
        if (Number.isFinite(left)) {
          if (left < 0)
            issues.push({
              ...base,
              kind: 'expired',
              expiresOn,
              daysLeft: left,
            });
          else if (
            row.spec.minValidDays !== null &&
            left < row.spec.minValidDays
          )
            issues.push({
              ...base,
              kind: 'short_validity',
              expiresOn,
              daysLeft: left,
            });
        }
      }
    }
  }
  const verdict: ReadyVerdict =
    required.length === 0
      ? 'no_spec'
      : !data.ready
        ? 'not_ready'
        : issues.length > 0
          ? 'attention'
          : 'ready';
  return { verdict, required: required.length, passed, issues };
}

/**
 * Files registered after the sign-off (a newer upload may change what
 * was signed off). Superseded files count: they were replaced by one.
 */
export function filesSince(
  files: readonly Pick<CaseFileView, 'registeredAt'>[],
  signedAt: string
): number {
  const t = Date.parse(signedAt);
  if (Number.isNaN(t)) return 0;
  return files.filter((f) => {
    const r = Date.parse(f.registeredAt);
    return !Number.isNaN(r) && r > t;
  }).length;
}

/** Today as YYYY-MM-DD in the browser's local zone. */
export function localToday(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** What the Ready check panel reads from GET /api/cases/[id]/ready. */
export interface ReadyData {
  files: CaseFilesData;
  signOff: SignOff | null;
  canSignOff: boolean;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;

/** Parses the route's answer; null when it is not that shape. */
export function parseReady(json: unknown): ReadyData | null {
  const j = obj(json);
  if (!j) return null;
  const files = parseCaseFiles(j);
  if (!files) return null;
  const s = obj(j.signOff);
  const noteId = typeof s?.noteId === 'string' ? s.noteId : null;
  const name = typeof s?.name === 'string' ? s.name : null;
  const at = typeof s?.at === 'string' ? s.at : null;
  return {
    files,
    signOff: noteId && name && at ? { noteId, name, at } : null,
    canSignOff: j.canSignOff === true,
  };
}
