/**
 * Jev on the case desk's uploads (migration 367): the automations cron's
 * pass. Takes the uploads 367 lists as due (switched-on workspaces, a bank
 * in shadow or on, or no bank; tried at most 3 times), asks Jev the
 * questions each one's facts allow in ONE request, and hands the answers to
 * desk_judgment_record, which decides the band and whether anything is
 * shown. A try that stores nothing is recorded with desk_judge_attempt.
 *
 * Text only: a PDF's text layer (no OCR; an image upload is judged on its
 * note and file name alone). Every string is masked in the check
 * (lib/typesafe/checks/desk-intake.ts) before it leaves the process, and
 * the gateway applies the AI transfer register. Never throws; never files,
 * rejects or sends anything.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { extractPdfPages } from '@/lib/ai/extract-text';
import { readDocument, type CaseFilesStorage } from '@/lib/case-files/bytes';
import { createSystemTask } from '@/lib/tasks/system';
import { getDecisionLayer } from '@/lib/typesafe';
import type {
  DeskIntakeJudgment,
  DeskIntakeInput,
} from '@/lib/typesafe/checks/desk-intake';
import {
  DESK_INTAKE_PREVIOUS_IDS,
  DESK_INTAKE_QS_VERSION,
} from '@/lib/typesafe/questions/desk-intake';

import { mergeDocTypes } from './doc-types';

const CASE_FILES_BUCKET = 'case-files';

/** Uploads per pass: each is one request of at most 2 s plus a retry. */
export const JUDGE_BATCH = 10;

/** Enough text for the questions; a longer PDF is cut, not refused. */
const PDF_LIMITS = { maxPages: 20, maxChars: 200_000, timeoutMs: 8_000 };
/** J9 reads an earlier version's first page only. */
const EARLIER_LIMITS = { maxPages: 1, maxChars: 20_000, timeoutMs: 8_000 };
/** A filed file: J9 reads its first page, the check sends two at most. */
const FILED_LIMITS = { maxPages: 2, maxChars: 40_000, timeoutMs: 8_000 };

/** Filed files per pass (386): each is one request plus up to 4 reads. */
export const RESCAN_BATCH = 5;

interface DueItem {
  itemId: string;
  accountId: string;
  bankCode: string | null;
  kind: string | null;
  docKey: string | null;
  caseRef: string | null;
  note: string | null;
  originalName: string | null;
  mime: string | null;
  storagePath: string | null;
}

/**
 * Where a case file's bytes are (386's rows): read through
 * lib/case-files/bytes, which reads only this install's own storage for
 * the file's own workspace and checks the recorded sha256.
 */
export interface CaseFileSource {
  accountId: string;
  customerDocumentId: string;
  mime: string | null;
  storageBucket: string | null;
  storagePath: string | null;
  mediaUrl: string | null;
  sha256: string | null;
}

export interface JudgeRunnerDeps {
  judge?: (input: DeskIntakeInput) => Promise<DeskIntakeJudgment>;
  /** A PDF upload's text per page; [] when it has none or cannot be read. */
  readPages?: (storagePath: string) => Promise<string[]>;
  /**
   * A case file's text per page: [] when it has none (not a PDF, or a PDF
   * with no text layer), null when it could not be read this time (a
   * storage error, a hash mismatch, an extraction timeout), which is
   * retried rather than taken as "nothing to compare".
   */
  readCaseFile?: (
    src: CaseFileSource,
    limits: typeof EARLIER_LIMITS
  ) => Promise<string[] | null>;
  clock?: () => Date;
}

export interface JudgeRunSummary {
  due: number;
  recorded: number;
  failed: number;
  nothingToAsk: number;
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

function toDue(r: Record<string, unknown>): DueItem | null {
  const itemId = str(r.item_id);
  const accountId = str(r.account_id);
  if (!itemId || !accountId) return null;
  return {
    itemId,
    accountId,
    bankCode: str(r.bank_code),
    kind: str(r.kind),
    docKey: str(r.doc_key),
    caseRef: str(r.case_ref),
    note: str(r.note),
    originalName: str(r.original_name),
    mime: str(r.mime),
    storagePath: str(r.storage_path),
  };
}

async function defaultReadPages(
  admin: SupabaseClient,
  storagePath: string
): Promise<string[]> {
  const { data, error } = await admin.storage
    .from(CASE_FILES_BUCKET)
    .download(storagePath);
  if (error || !data) return [];
  return extractPdfPages(
    new Uint8Array(await data.arrayBuffer()),
    PDF_LIMITS
  ).catch(() => []);
}

async function defaultReadCaseFile(
  admin: SupabaseClient,
  src: CaseFileSource,
  limits: typeof EARLIER_LIMITS
): Promise<string[] | null> {
  if (src.mime !== 'application/pdf') return [];
  const read = await readDocument(
    {
      accountId: src.accountId,
      id: src.customerDocumentId,
      storageBucket: src.storageBucket,
      storagePath: src.storagePath,
      mediaUrl: src.mediaUrl,
      sha256: src.sha256,
    },
    { storage: admin.storage as unknown as CaseFilesStorage }
  );
  if (read.kind !== 'bytes') return null;
  return extractPdfPages(read.bytes, limits).catch(() => null);
}

/** A 386 row as a CaseFileSource (the workspace is the caller's). */
function sourceOf(
  r: Record<string, unknown>,
  accountId: string
): CaseFileSource | null {
  const id = str(r.customer_document_id);
  if (!id) return null;
  return {
    accountId,
    customerDocumentId: id,
    mime: str(r.mime),
    storageBucket: str(r.storage_bucket),
    storagePath: str(r.storage_path),
    mediaUrl: str(r.media_url),
    sha256: str(r.sha256),
  };
}

/**
 * The earlier versions 386 lists (newest first, at most three), each
 * with its first page's text; one with no text is left out. fileIds[k]
 * is the file previous[k] came from: J9a is previous[0], and so on.
 */
async function earlierVersions(
  rows: unknown,
  accountId: string,
  read: (src: CaseFileSource) => Promise<string[] | null>
): Promise<{
  fileIds: string[];
  previous: { label: string; text: string }[];
  /** Some earlier version could not be read this time. */
  unread: boolean;
}> {
  const out = {
    fileIds: [] as string[],
    previous: [] as { label: string; text: string }[],
    unread: false,
  };
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (out.previous.length >= DESK_INTAKE_PREVIOUS_IDS.length) break;
    const r = raw as Record<string, unknown>;
    const fileId = str(r.file_id);
    const src = sourceOf(r, accountId);
    if (!fileId || !src) continue;
    const pages = await read(src);
    if (pages === null) {
      out.unread = true;
      continue;
    }
    const text = (pages[0] ?? '').trim();
    if (text === '') continue;
    out.fileIds.push(fileId);
    out.previous.push({
      label: `${str(r.doc_key) ?? 'file'} v${String(r.version ?? '?')}`,
      text,
    });
  }
  return out;
}

/** The workspace's banks, for J2 (code, name, its desk short code). */
async function banksOf(admin: SupabaseClient, accountId: string) {
  const [banks, codes] = await Promise.all([
    admin.from('case_banks').select('code, name').eq('account_id', accountId),
    admin
      .from('desk_bank_codes')
      .select('bank_code, short_code')
      .eq('account_id', accountId),
  ]);
  const short = new Map(
    (codes.data ?? []).map((c) => [String(c.bank_code), String(c.short_code)])
  );
  return (banks.data ?? []).map((b) => ({
    code: String(b.code),
    name: String(b.name ?? b.code),
    aliases: short.has(String(b.code)) ? [short.get(String(b.code))!] : [],
  }));
}

/** A bank's checklist (every product), labelled, for J3 and J6. */
async function docTypesOf(
  admin: SupabaseClient,
  accountId: string,
  bankCode: string | null
) {
  let req = admin
    .from('case_doc_requirements')
    .select('doc_key, label, position')
    .eq('account_id', accountId);
  let spec = admin
    .from('case_file_specs')
    .select('doc_key')
    .eq('account_id', accountId);
  if (bankCode) {
    req = req.eq('bank_code', bankCode);
    spec = spec.eq('bank_code', bankCode);
  }
  const [r, s] = await Promise.all([req, spec]);
  return mergeDocTypes(
    (r.data ?? []).map((x) => ({ key: x.doc_key, label: x.label })),
    (s.data ?? []).map((x) => x.doc_key)
  ).map((d) => ({ key: d.key, definition: d.label }));
}

/** What Jev is asked about one upload: only what its facts allow. */
export function judgeInputFor(
  item: DueItem,
  facts: {
    banks: { code: string; name: string; aliases: string[] }[];
    docTypes: { key: string; definition: string }[];
    pages: string[];
    /** J9: the named case's earlier versions (386). */
    previous?: { label: string; text: string }[];
  }
): DeskIntakeInput {
  const hasText = facts.pages.some((p) => p.trim() !== '');
  const slotType =
    item.kind === 'pending_doc' && item.docKey
      ? facts.docTypes.find((d) => d.key === item.docKey)
      : undefined;
  return {
    accountId: item.accountId,
    // J1: the upload carries no kind.
    askKind: item.kind === null,
    // J2: it names no bank.
    banks: item.bankCode === null ? facts.banks : undefined,
    note: item.note ?? undefined,
    fileName: item.originalName ?? undefined,
    // J3 / J7: a file with text.
    pages: hasText ? facts.pages : undefined,
    pageCount: hasText ? facts.pages.length : undefined,
    docTypes: hasText && facts.docTypes.length > 0 ? facts.docTypes : undefined,
    // J6: a pending document for a named slot.
    slot: hasText && slotType ? slotType : undefined,
    // J9: the named case's earlier versions, against a file with text.
    previous:
      hasText && facts.previous && facts.previous.length > 0
        ? facts.previous
        : undefined,
    // J10: an information upload.
    info:
      item.kind === 'info' && item.note
        ? { note: item.note, stage: '' }
        : undefined,
  };
}

/**
 * One pass. Null when this install has no TypeSafe layer (nothing to do).
 * Never throws: a failure is counted and recorded as an attempt.
 */
export async function runDeskJudgments(
  admin: SupabaseClient,
  deps: JudgeRunnerDeps = {}
): Promise<JudgeRunSummary | null> {
  const layer = deps.judge ? null : getDecisionLayer();
  const judge =
    deps.judge ?? (layer ? (x: DeskIntakeInput) => layer.deskIntake(x) : null);
  if (!judge) return null;
  const now = (deps.clock ?? (() => new Date()))();
  const readPages =
    deps.readPages ?? ((p: string) => defaultReadPages(admin, p));
  const readCaseFile =
    deps.readCaseFile ??
    ((src: CaseFileSource, limits: typeof EARLIER_LIMITS) =>
      defaultReadCaseFile(admin, src, limits));
  const summary: JudgeRunSummary = {
    due: 0,
    recorded: 0,
    failed: 0,
    nothingToAsk: 0,
  };
  try {
    const { data, error } = await admin.rpc('desk_judge_items_due', {
      p_version: DESK_INTAKE_QS_VERSION,
      p_limit: JUDGE_BATCH,
      p_now: now.toISOString(),
    });
    if (error) {
      console.error('[desk-judge] could not list due uploads:', error.code);
      return summary;
    }
    const items = ((data ?? []) as Record<string, unknown>[])
      .map(toDue)
      .filter((i): i is DueItem => i !== null);
    summary.due = items.length;
    const banks = new Map<string, Awaited<ReturnType<typeof banksOf>>>();
    for (const item of items) {
      try {
        if (!banks.has(item.accountId))
          banks.set(item.accountId, await banksOf(admin, item.accountId));
        const pages =
          item.storagePath && item.mime === 'application/pdf'
            ? await readPages(item.storagePath)
            : [];
        const docTypes = await docTypesOf(admin, item.accountId, item.bankCode);
        // J9 (386): only an upload with text that names a case.
        let previous: { label: string; text: string }[] = [];
        if (item.caseRef && pages.some((p) => p.trim() !== '')) {
          const prev = await admin.rpc('desk_judge_previous_files', {
            p_item: item.itemId,
          });
          if (!prev.error)
            previous = (
              await earlierVersions(prev.data, item.accountId, (src) =>
                readCaseFile(src, EARLIER_LIMITS)
              )
            ).previous;
        }
        const res = await judge(
          judgeInputFor(item, {
            banks: banks.get(item.accountId) ?? [],
            docTypes,
            pages,
            previous,
          })
        );
        if (res.ok) {
          const rec = await admin.rpc('desk_judgment_record', {
            p_item: item.itemId,
            p_version: res.version,
            p_state_sha256: res.stateSha256,
            p_latency_ms: Math.round(res.latencyMs),
            p_rows: res.rows,
          });
          if (rec.error) throw new Error(`record ${rec.error.code ?? ''}`);
          summary.recorded++;
          continue;
        }
        const final = res.errorCode === 'NOTHING_TO_ASK';
        if (final) summary.nothingToAsk++;
        else summary.failed++;
        await admin.rpc('desk_judge_attempt', {
          p_item: item.itemId,
          p_version: DESK_INTAKE_QS_VERSION,
          p_error: String(res.errorCode)
            .replace(/[^A-Za-z0-9_]/g, '_')
            .slice(0, 64),
          p_final: final,
          p_now: now.toISOString(),
        });
      } catch (err) {
        summary.failed++;
        console.error(
          '[desk-judge] upload',
          item.itemId,
          err instanceof Error ? err.message : 'failed'
        );
        await admin
          .rpc('desk_judge_attempt', {
            p_item: item.itemId,
            p_version: DESK_INTAKE_QS_VERSION,
            p_error: 'RUNNER_ERROR',
            p_final: false,
            p_now: now.toISOString(),
          })
          .then(
            () => undefined,
            () => undefined
          );
      }
    }
  } catch (err) {
    console.error(
      '[desk-judge] pass failed:',
      err instanceof Error ? err.message : err
    );
  }
  return summary;
}

/**
 * J9 on filed case files (migration 386): the files 386 lists as due (a
 * classified PDF on an open case whose bank Jev is in shadow or on for,
 * with an earlier version) are compared with up to three earlier
 * versions in ONE request that asks only J9, and the answers go to
 * desk_file_judgment_record with the file each was compared with. A try
 * that stores nothing is recorded with desk_file_judge_attempt. Same
 * rules as the upload pass: text only, masked in the check, the AI
 * transfer register in the gateway; never throws; changes no file.
 */
export async function runDeskFileRescans(
  admin: SupabaseClient,
  deps: JudgeRunnerDeps = {}
): Promise<JudgeRunSummary | null> {
  const layer = deps.judge ? null : getDecisionLayer();
  const judge =
    deps.judge ?? (layer ? (x: DeskIntakeInput) => layer.deskIntake(x) : null);
  if (!judge) return null;
  const now = (deps.clock ?? (() => new Date()))();
  const readCaseFile =
    deps.readCaseFile ??
    ((src: CaseFileSource, limits: typeof EARLIER_LIMITS) =>
      defaultReadCaseFile(admin, src, limits));
  const summary: JudgeRunSummary = {
    due: 0,
    recorded: 0,
    failed: 0,
    nothingToAsk: 0,
  };
  const attempt = (fileId: string, error: string, final: boolean) =>
    admin
      .rpc('desk_file_judge_attempt', {
        p_file: fileId,
        p_version: DESK_INTAKE_QS_VERSION,
        p_error: error.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 64),
        p_final: final,
        p_now: now.toISOString(),
      })
      .then(
        () => undefined,
        () => undefined
      );
  try {
    const { data, error } = await admin.rpc('desk_judge_files_due', {
      p_version: DESK_INTAKE_QS_VERSION,
      p_limit: RESCAN_BATCH,
      p_now: now.toISOString(),
    });
    if (error) {
      console.error('[desk-judge] could not list due files:', error.code);
      return summary;
    }
    const files = (Array.isArray(data) ? data : []) as Record<
      string,
      unknown
    >[];
    for (const f of files) {
      const fileId = str(f.file_id);
      const accountId = str(f.account_id);
      const src = accountId ? sourceOf(f, accountId) : null;
      if (!fileId || !accountId || !src) continue;
      summary.due++;
      try {
        const pages = await readCaseFile(src, FILED_LIMITS);
        if (pages === null) throw new Error('file not read');
        // No text on this file, or no earlier version with text (all of
        // them read): nothing to compare, never again for this version.
        const prev = pages.some((p) => p.trim() !== '')
          ? await admin.rpc('desk_judge_file_previous', { p_file: fileId })
          : null;
        if (prev?.error) throw new Error(`previous ${prev.error.code ?? ''}`);
        const earlier = prev
          ? await earlierVersions(prev.data, accountId, (s) =>
              readCaseFile(s, EARLIER_LIMITS)
            )
          : { fileIds: [], previous: [], unread: false };
        if (earlier.previous.length === 0) {
          if (earlier.unread) throw new Error('earlier version not read');
          summary.nothingToAsk++;
          await attempt(fileId, 'NOTHING_TO_COMPARE', true);
          continue;
        }
        const res = await judge({
          accountId,
          rescanOnly: true,
          pages,
          pageCount: pages.length,
          previous: earlier.previous,
        });
        if (!res.ok) {
          const final = res.errorCode === 'NOTHING_TO_ASK';
          if (final) summary.nothingToAsk++;
          else summary.failed++;
          await attempt(fileId, String(res.errorCode), final);
          continue;
        }
        const rows = res.rows.flatMap((r) => {
          const k = (DESK_INTAKE_PREVIOUS_IDS as readonly string[]).indexOf(
            r.question_id
          );
          const compared = k >= 0 ? earlier.fileIds[k] : undefined;
          return compared ? [{ ...r, compared_file_id: compared }] : [];
        });
        if (rows.length === 0) {
          summary.nothingToAsk++;
          await attempt(fileId, 'NOTHING_TO_ASK', true);
          continue;
        }
        const rec = await admin.rpc('desk_file_judgment_record', {
          p_file: fileId,
          p_version: res.version,
          p_state_sha256: res.stateSha256,
          p_latency_ms: Math.round(res.latencyMs),
          p_rows: rows,
        });
        if (rec.error) throw new Error(`record ${rec.error.code ?? ''}`);
        // 0: switched off mid-pass, or already recorded.
        if (Number(rec.data) > 0) summary.recorded++;
      } catch (err) {
        summary.failed++;
        console.error(
          '[desk-judge] file',
          fileId,
          err instanceof Error ? err.message : 'failed'
        );
        await attempt(fileId, 'RUNNER_ERROR', false);
      }
    }
  } catch (err) {
    console.error(
      '[desk-judge] file pass failed:',
      err instanceof Error ? err.message : err
    );
  }
  return summary;
}

export interface DemotionSummary {
  demoted: number;
  told: number;
  failed: number;
}

/**
 * The daily precision check (migration 367, design 7.3 step 5): SQL
 * switches Strong off for a question below the workspace's target and
 * returns the demotions of the last day; each becomes one follow-up task
 * for the desk lead (deduplicated on its source_ref, so a retry never
 * raises a second). Null when the check could not run. Never throws.
 */
export async function runDeskJudgeDemotions(
  admin: SupabaseClient,
  createTask: typeof createSystemTask = createSystemTask,
  now: () => Date = () => new Date()
): Promise<DemotionSummary | null> {
  let rows: Record<string, unknown>[];
  try {
    const { data, error } = await admin.rpc('desk_judge_demote_due', {
      p_now: now().toISOString(),
    });
    if (error) {
      console.error('[desk-judge] precision check failed:', error.code);
      return null;
    }
    // A TABLE function answers an array; anything else is no rows.
    rows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
  } catch (err) {
    console.error(
      `[desk-judge] precision check failed: ${err instanceof Error ? err.name : typeof err}`
    );
    return null;
  }
  const summary: DemotionSummary = { demoted: rows.length, told: 0, failed: 0 };
  for (const r of rows) {
    const accountId = str(r.account_id);
    const question = str(r.question_id);
    const demotedAt = str(r.demoted_at);
    if (!accountId || !question || !demotedAt) continue;
    const pct = (v: unknown) => `${Math.round(Number(v) * 1000) / 10}%`;
    try {
      const t = await createTask(admin, {
        accountId,
        kind: 'follow_up',
        source: 'automation',
        sourceRef: `desk_judge_demoted:${question}:${demotedAt.slice(0, 19)}`,
        title: `Jev's Strong suggestions were switched off for ${question}`,
        note: `In the last 7 days Strong was right ${String(r.correct)} of ${String(r.decided)} times (${pct(r.hit_rate)}), below the ${pct(r.target)} target. Possible suggestions still show. Set the question's threshold again in Settings > Case desk to bring Strong back.`,
        assignedTo: str(r.lead_id),
        meta: {
          desk_judge_question: question,
          desk_judge_decided: r.decided,
          desk_judge_correct: r.correct,
        },
      });
      if (t.created) summary.told += 1;
    } catch (err) {
      summary.failed += 1;
      console.error(
        `[desk-judge] demotion task failed: ${err instanceof Error ? err.name : typeof err}`
      );
    }
  }
  return summary;
}
