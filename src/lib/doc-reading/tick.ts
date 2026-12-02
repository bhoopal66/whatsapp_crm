/**
 * The document reader's tick (migration 386), run by the automations
 * cron once a minute inside after(): claim up to DOC_READING_BATCH due
 * readings, read each, settle each. Pure orchestration over ports
 * (`DocReadingPorts`), so every branch is unit-tested; `server.ts` binds
 * the real ones.
 *
 * Per reading:
 *   1. The workspace switched reading off since it was queued, or the
 *      type is not a PDF or a picture: `skipped`.
 *   2. Pass 1: a PDF's text layer (a scanned PDF is `skipped`, reason
 *      `unreadable_scan`: no page renderer here), else Tesseract.
 *   3. Jev judges each pass (verdict.ts). No Jev: `unjudged`, stop.
 *   4. Not readable, and AI vision on and a key: pass 2 on the original.
 *   5. Still not, and enhancement on and the sidecar configured: an
 *      enhanced copy is stored beside the original, read by Tesseract and
 *      then (if allowed) AI vision. Its text is `needs_check`.
 * The original file is never changed. A deadline (45 s by default)
 * starts no new reading once passed. Never throws: an item that fails
 * is settled `retry` (ours) or `failed` (the file's), with a code only.
 */
import type { DocumentRead } from '@/lib/case-files/bytes';

import {
  DOC_TYPES,
  DOC_TYPE_DESCRIPTIONS,
  allFieldValues,
  detectFields,
  fieldsFor,
  type DocType,
  type FieldName,
} from './fields';
import {
  EMPTY_TEXT_JUDGMENT,
  JEV_MIN_P,
  bestPass,
  finalStatus,
  mayEscalate,
  type Engine,
  type Pass,
  type PassJudgment,
} from './verdict';
import type { EnhanceFactor, EnhanceResult } from './enhance';
import type { OcrResult } from './ocr';
import type { VisionResult } from './vision';

export const DOC_READING_BATCH = 5;
export const DOC_READING_DEADLINE_MS = 45_000;

export interface ClaimedReading {
  id: string;
  account_id: string;
  document_id: string;
  attempts: number;
  claimed_at: string;
  kind: string | null;
  mime: string | null;
  original_name: string | null;
  source: string | null;
  media_url: string | null;
  storage_bucket: string | null;
  storage_path: string | null;
  sha256: string | null;
  enabled: boolean;
  ai_vision: boolean;
  enhance: boolean;
  enhance_creativity: number;
  enhance_factor: number;
}

export type PdfText =
  | { ok: true; text: string }
  | {
      ok: false;
      reason: 'scanned' | 'too_large' | 'timeout' | 'unreadable' | 'image';
    };

/** Jev's answer for one pass: unavailable (no Jev), failed, or judged. */
export type JudgeOutcome =
  | { kind: 'unavailable' }
  | { kind: 'failed' }
  | { kind: 'judged'; judgment: PassJudgment };

export interface SettleResult {
  status: string;
  engine: Engine | null;
  enhanced: boolean;
  enhanced_path: string | null;
  text: string | null;
  fields: Partial<Record<FieldName, string>>;
  missing_fields: FieldName[];
  doc_type: DocType | null;
  p_doc_type: number | null;
  readability: string | null;
  p_readable: number | null;
  passes: {
    engine: Engine;
    enhanced: boolean;
    readability: string | null;
    p: number | null;
    chars: number;
  }[];
  reason: string | null;
}

export interface DocReadingPorts {
  claim(limit: number): Promise<ClaimedReading[]>;
  settle(
    item: ClaimedReading,
    outcome: 'done' | 'retry' | 'failed' | 'release',
    result: SettleResult | null,
    error: string | null
  ): Promise<void>;
  readBytes(item: ClaimedReading): Promise<DocumentRead>;
  pdfText(bytes: Uint8Array): Promise<PdfText>;
  /** `enhanced`: the sidecar's copy, larger than any original. */
  ocr(bytes: Uint8Array, opts?: { enhanced?: boolean }): Promise<OcrResult>;
  /** Whether Jev may be asked for this workspace at all. */
  jevAvailable(accountId: string): boolean;
  judge(input: {
    accountId: string;
    text: string;
    /** The values found, masked out before the text leaves. */
    values: string[];
    candidates: string[];
    foundFields: string[];
    missingFields: string[];
  }): Promise<JudgeOutcome>;
  vision(
    accountId: string,
    image: Uint8Array,
    opts?: { enhanced?: boolean }
  ): Promise<VisionResult>;
  enhanceConfigured(): boolean;
  enhance(
    image: Uint8Array,
    opts: { factor: EnhanceFactor; creativity: number; mime: string | null }
  ): Promise<EnhanceResult>;
  /** Stores the enhanced PNG; its path, or null when it could not be saved. */
  storeEnhanced(item: ClaimedReading, png: Uint8Array): Promise<string | null>;
  now(): number;
}

export interface TickOutcome {
  claimed: number;
  settled: Record<string, number>;
  stoppedEarly: boolean;
}

type FileKind = 'pdf' | 'image' | null;

/**
 * File names read when the type says nothing (none, or
 * application/octet-stream). 386's enqueue trigger uses the same
 * expression; tick.test.ts reads the migration to keep them equal.
 */
export const DOC_FILE_EXTENSIONS = 'pdf|jpe?g|png|webp|tiff?|bmp|heic|heif';
const EXTENSION = new RegExp(`\\.(${DOC_FILE_EXTENSIONS})$`, 'i');

export function fileKind(
  mime: string | null,
  name: string | null,
  kind: string | null
): FileKind {
  const m = (mime ?? '').toLowerCase();
  if (m === 'application/pdf') return 'pdf';
  if (/^image\/(jpeg|jpg|png|webp|tiff|bmp|gif|heic|heif)$/.test(m))
    return 'image';
  if (m === '' || m === 'application/octet-stream') {
    if (/\.pdf$/i.test(name ?? '')) return 'pdf';
    if (EXTENSION.test(name ?? '')) return 'image';
    if (kind === 'image') return 'image';
  }
  return null;
}

const asFactor = (n: number): EnhanceFactor => (n === 1 || n === 4 ? n : 2);

interface Judged {
  pass: Pass;
  /** The kinds the rules found, most likely first. */
  detected: DocType[];
  /** The kinds offered to Jev (its typeIndex points here). */
  offered: DocType[];
}

/** The detection and Jev's view of one pass's text. */
async function judgePass(
  ports: DocReadingPorts,
  item: ClaimedReading,
  engine: Engine,
  enhanced: boolean,
  text: string,
  jev: boolean
): Promise<Judged> {
  const det = detectFields(text);
  // No keyword matched: Jev may still recognise one of the kinds.
  const offered = det.candidates.length ? det.candidates : [...DOC_TYPES];
  const kinds = { detected: det.candidates, offered };
  if (!jev)
    return { pass: { engine, enhanced, text, judgment: null }, ...kinds };
  if (text.trim() === '')
    return {
      pass: { engine, enhanced, text, judgment: EMPTY_TEXT_JUDGMENT },
      ...kinds,
    };
  const out = await ports.judge({
    accountId: item.account_id,
    text,
    values: allFieldValues(text),
    candidates: offered.map((t) => DOC_TYPE_DESCRIPTIONS[t]),
    foundFields: Object.keys(det.fields),
    missingFields: det.missing,
  });
  return {
    pass: {
      engine,
      enhanced,
      text,
      judgment: out.kind === 'judged' ? out.judgment : null,
    },
    ...kinds,
  };
}

/** The settle payload for the passes run. Pure. */
export function buildResult(
  judged: readonly Judged[],
  enhancedPathValue: string | null,
  reason: string | null
): SettleResult {
  const passes = judged.map((j) => j.pass);
  const kept = bestPass(passes);
  const keptJudged = judged.find((j) => j.pass === kept) ?? null;
  const status = finalStatus(passes, kept);
  const text = kept?.text ?? '';
  // Jev's kind when it is sure, else the rules' first candidate.
  const j = kept?.judgment ?? null;
  const jevType =
    j && j.typeIndex !== null && j.pType >= JEV_MIN_P
      ? (keptJudged?.offered[j.typeIndex] ?? null)
      : null;
  const docType = jevType ?? keptJudged?.detected[0] ?? null;
  const found = docType
    ? fieldsFor(docType, text)
    : { fields: {}, missing: [] as FieldName[] };
  return {
    status,
    engine: kept?.engine ?? null,
    enhanced: kept?.enhanced ?? false,
    // Kept whenever a copy was stored, so the erase finds it.
    enhanced_path: enhancedPathValue,
    text: text.trim() === '' ? null : text,
    fields: found.fields,
    missing_fields: found.missing,
    doc_type: docType,
    p_doc_type: jevType ? (j?.pType ?? null) : null,
    readability: j?.readability ?? null,
    p_readable: j ? j.p : null,
    passes: passes.map((p) => ({
      engine: p.engine,
      enhanced: p.enhanced,
      readability: p.judgment?.readability ?? null,
      p: p.judgment?.p ?? null,
      chars: p.text.length,
    })),
    reason: reason ?? (status === 'unjudged' ? 'no_jev' : null),
  };
}

const skipped = (reason: string): SettleResult => ({
  status: 'skipped',
  engine: null,
  enhanced: false,
  enhanced_path: null,
  text: null,
  fields: {},
  missing_fields: [],
  doc_type: null,
  p_doc_type: null,
  readability: null,
  p_readable: null,
  passes: [],
  reason,
});

/** Reads one claimed item; the settle it calls for. Never throws. */
export async function readOne(
  ports: DocReadingPorts,
  item: ClaimedReading
): Promise<{
  outcome: 'done' | 'retry' | 'failed';
  result: SettleResult | null;
  error: string | null;
}> {
  if (!item.enabled)
    return { outcome: 'done', result: skipped('off'), error: null };
  const kind = fileKind(item.mime, item.original_name, item.kind);
  if (!kind)
    return {
      outcome: 'done',
      result: skipped('unsupported_type'),
      error: null,
    };

  const read = await ports.readBytes(item);
  if (read.kind === 'unavailable')
    return { outcome: 'retry', result: null, error: 'storage_unavailable' };
  if (read.kind !== 'bytes')
    return {
      outcome: 'failed',
      result: null,
      error: read.kind === 'mismatch' ? 'hash_mismatch' : 'file_unreadable',
    };
  const bytes = read.bytes;
  const jev = ports.jevAvailable(item.account_id);
  const judged: Judged[] = [];

  // Pass 1.
  if (kind === 'pdf') {
    const pdf = await ports.pdfText(bytes);
    if (!pdf.ok) {
      if (pdf.reason === 'scanned')
        return {
          outcome: 'done',
          result: skipped('unreadable_scan'),
          error: null,
        };
      return { outcome: 'failed', result: null, error: `pdf_${pdf.reason}` };
    }
    judged.push(
      await judgePass(ports, item, 'text_layer', false, pdf.text, jev)
    );
    // A text layer is the file's own text: nothing to read again.
    return {
      outcome: 'done',
      result: buildResult(judged, null, null),
      error: null,
    };
  }

  const ocr = await ports.ocr(bytes);
  if (!ocr.ok) {
    // Ours, not the file's: try again later.
    if (
      ocr.reason === 'timeout' ||
      ocr.reason === 'ocr_failed' ||
      ocr.reason === 'no_language_data'
    )
      return { outcome: 'retry', result: null, error: ocr.reason };
    return { outcome: 'failed', result: null, error: `image_${ocr.reason}` };
  }
  judged.push(await judgePass(ports, item, 'tesseract', false, ocr.text, jev));
  let reason: string | null = null;

  // Pass 2: AI vision on the original.
  if (mayEscalate(judged.map((j) => j.pass)) && item.ai_vision) {
    const v = await ports.vision(item.account_id, bytes);
    if (v.ok)
      judged.push(
        await judgePass(ports, item, 'ai_vision', false, v.text, jev)
      );
    else reason = `vision_${v.reason}`;
  }

  // Pass 3: an enhanced copy.
  let storedPath: string | null = null;
  if (mayEscalate(judged.map((j) => j.pass)) && item.enhance) {
    if (!ports.enhanceConfigured()) {
      reason = 'enhance_not_configured';
    } else {
      const e = await ports.enhance(bytes, {
        factor: asFactor(item.enhance_factor),
        creativity: item.enhance_creativity,
        mime: item.mime,
      });
      if (!e.ok) {
        reason = `enhance_${e.reason}`;
      } else {
        storedPath = await ports.storeEnhanced(item, e.png);
        if (!storedPath) {
          reason = 'enhance_not_stored';
        } else {
          const o2 = await ports.ocr(e.png, { enhanced: true });
          if (o2.ok)
            judged.push(
              await judgePass(ports, item, 'tesseract', true, o2.text, jev)
            );
          else reason = `enhanced_ocr_${o2.reason}`;
          if (mayEscalate(judged.map((j) => j.pass)) && item.ai_vision) {
            const v2 = await ports.vision(item.account_id, e.png, {
              enhanced: true,
            });
            if (v2.ok)
              judged.push(
                await judgePass(ports, item, 'ai_vision', true, v2.text, jev)
              );
            else reason = `enhanced_vision_${v2.reason}`;
          }
        }
      }
    }
  }

  const result = buildResult(judged, storedPath, null);
  // Say why the reading stopped where it did, when it is not obvious.
  if (!result.reason && result.status !== 'read' && reason)
    result.reason = reason;
  // A judgment that failed mid-way (Jev answered pass 1, not pass 2).
  if (result.status === 'unjudged' && jev) result.reason = 'jev_failed';
  return { outcome: 'done', result, error: null };
}

export async function runDocReadingTick(
  ports: DocReadingPorts,
  opts: { limit?: number; deadlineMs?: number } = {}
): Promise<TickOutcome> {
  const started = ports.now();
  const deadline = started + (opts.deadlineMs ?? DOC_READING_DEADLINE_MS);
  const out: TickOutcome = { claimed: 0, settled: {}, stoppedEarly: false };
  let items: ClaimedReading[];
  try {
    items = await ports.claim(opts.limit ?? DOC_READING_BATCH);
  } catch (err) {
    console.error(
      '[doc-reading] claim failed:',
      err instanceof Error ? err.name : 'error'
    );
    return out;
  }
  out.claimed = items.length;
  for (const item of items) {
    // Past the deadline, the rest are handed back at once, their attempt
    // returned: they were never started.
    if (ports.now() >= deadline) {
      out.stoppedEarly = true;
      try {
        await ports.settle(item, 'release', null, null);
      } catch (err) {
        console.error(
          `[doc-reading] release ${item.id} failed:`,
          err instanceof Error ? err.name : 'error'
        );
      }
      continue;
    }
    let r: Awaited<ReturnType<typeof readOne>>;
    try {
      r = await readOne(ports, item);
    } catch (err) {
      // The error's name only: a message can carry document text.
      console.error(
        `[doc-reading] reading ${item.id} failed:`,
        err instanceof Error ? err.name : 'error'
      );
      r = { outcome: 'retry', result: null, error: 'error' };
    }
    try {
      await ports.settle(item, r.outcome, r.result, r.error);
      const key = r.result?.status ?? r.outcome;
      out.settled[key] = (out.settled[key] ?? 0) + 1;
    } catch (err) {
      console.error(
        `[doc-reading] settle ${item.id} failed:`,
        err instanceof Error ? err.name : 'error'
      );
    }
  }
  return out;
}
