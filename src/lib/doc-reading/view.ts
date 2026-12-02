/**
 * Document readings (migration 386) as the screens see them. Pure and
 * free of server imports, so the Documents card can use it.
 */
import { READING_STATUSES, type ReadingStatus } from './verdict';

export const READING_COLUMNS =
  'id, document_id, status, engine, enhanced, enhanced_path, read_text, corrected_text, fields, missing_fields, doc_type, readability, last_error, read_at, confirmed_at';

export type ReadingEngine = 'text_layer' | 'tesseract' | 'ai_vision';

export interface ReadingView {
  id: string;
  documentId: string;
  status: ReadingStatus;
  engine: ReadingEngine | null;
  /** The text came from the enhanced copy. */
  enhanced: boolean;
  /** An app link to the enhanced copy, with the caller's pass; else null. */
  enhancedUrl: string | null;
  /** What was read. */
  text: string | null;
  /** What a person corrected it to, if they did. */
  correctedText: string | null;
  fields: Record<string, string>;
  missingFields: string[];
  docType: string | null;
  reason: string | null;
  readAt: string | null;
  confirmedAt: string | null;
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

const ENGINES: readonly ReadingEngine[] = [
  'text_layer',
  'tesseract',
  'ai_vision',
];

/** A row as the card shows it, or null when a required column is off. */
export function readingView(
  row: unknown,
  enhancedUrl: string | null = null
): ReadingView | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const id = str(r.id);
  const documentId = str(r.document_id);
  const status = READING_STATUSES.includes(r.status as ReadingStatus)
    ? (r.status as ReadingStatus)
    : null;
  if (!id || !documentId || !status) return null;
  const fields: Record<string, string> = {};
  if (r.fields && typeof r.fields === 'object' && !Array.isArray(r.fields))
    for (const [k, v] of Object.entries(r.fields as Record<string, unknown>))
      if (typeof v === 'string') fields[k] = v;
  return {
    id,
    documentId,
    status,
    engine: ENGINES.includes(r.engine as ReadingEngine)
      ? (r.engine as ReadingEngine)
      : null,
    enhanced: r.enhanced === true,
    enhancedUrl,
    text: str(r.read_text),
    correctedText: str(r.corrected_text),
    fields,
    missingFields: Array.isArray(r.missing_fields)
      ? r.missing_fields.filter((f): f is string => typeof f === 'string')
      : [],
    docType: str(r.doc_type),
    reason: str(r.last_error),
    readAt: str(r.read_at),
    confirmedAt: str(r.confirmed_at),
  };
}

/**
 * GET …/documents/readings, read in the browser: the workspace's switch
 * and the readings by document id.
 */
export function parseReadingsResponse(json: unknown): {
  enabled: boolean;
  byDocument: Record<string, ReadingView>;
} | null {
  if (!json || typeof json !== 'object') return null;
  const list = (json as { readings?: unknown }).readings;
  if (!Array.isArray(list)) return null;
  const out: Record<string, ReadingView> = {};
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const v = item as Record<string, unknown>;
    // The server already shaped it; re-check the parts the card relies on.
    if (
      typeof v.id === 'string' &&
      typeof v.documentId === 'string' &&
      READING_STATUSES.includes(v.status as ReadingStatus)
    )
      out[v.documentId] = v as unknown as ReadingView;
  }
  return {
    enabled: (json as { enabled?: unknown }).enabled === true,
    byDocument: out,
  };
}

export type ReadingBadgeKey =
  | 'pending'
  | 'reading'
  | 'read'
  | 'needsCheck'
  | 'confirmed'
  | 'partly'
  | 'unreadable'
  | 'unjudged'
  | 'failed'
  | 'skipped';

export type ReadingTone =
  'muted' | 'success' | 'warning' | 'destructive' | 'info';

/** The catalogue key and tone of a status badge (shown with an icon and a word). */
export function readingBadge(status: ReadingStatus): {
  key: ReadingBadgeKey;
  tone: ReadingTone;
} {
  switch (status) {
    case 'pending':
      return { key: 'pending', tone: 'muted' };
    case 'reading':
      return { key: 'reading', tone: 'muted' };
    case 'read':
      return { key: 'read', tone: 'success' };
    case 'needs_check':
      return { key: 'needsCheck', tone: 'warning' };
    case 'confirmed':
      return { key: 'confirmed', tone: 'success' };
    case 'partly':
      return { key: 'partly', tone: 'warning' };
    case 'unreadable':
      return { key: 'unreadable', tone: 'destructive' };
    case 'unjudged':
      return { key: 'unjudged', tone: 'info' };
    case 'failed':
      return { key: 'failed', tone: 'destructive' };
    case 'skipped':
      return { key: 'skipped', tone: 'muted' };
    default: {
      const never: never = status;
      return never;
    }
  }
}

/** A person may confirm (and correct) the text in these states. */
export function canConfirmStatus(status: ReadingStatus): boolean {
  return status === 'read' || status === 'needs_check' || status === 'partly';
}

/** An owner/admin may (re)queue a document in these states, or with no reading. */
export function canRetryStatus(status: ReadingStatus | null): boolean {
  return (
    status === null ||
    !(status === 'pending' || status === 'reading' || status === 'confirmed')
  );
}

/** The text to show: what a person corrected it to, else what was read. */
export function shownText(r: ReadingView): string | null {
  return r.correctedText ?? r.text;
}

/** Skip reasons the card explains in words; others show the generic line. */
export const KNOWN_SKIP_REASONS = [
  'off',
  'unsupported_type',
  'unreadable_scan',
] as const;
