/**
 * Jev on the case desk's uploads (migration 350): the automations cron's
 * pass. Takes the uploads 350 lists as due (switched-on workspaces, a bank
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
import { createSystemTask } from '@/lib/tasks/system';
import { getDecisionLayer } from '@/lib/typesafe';
import type {
  DeskIntakeJudgment,
  DeskIntakeInput,
} from '@/lib/typesafe/checks/desk-intake';
import { DESK_INTAKE_QS_VERSION } from '@/lib/typesafe/questions/desk-intake';

import { mergeDocTypes } from './doc-types';

const CASE_FILES_BUCKET = 'case-files';

/** Uploads per pass: each is one request of at most 2 s plus a retry. */
export const JUDGE_BATCH = 10;

/** Enough text for the questions; a longer PDF is cut, not refused. */
const PDF_LIMITS = { maxPages: 20, maxChars: 200_000, timeoutMs: 8_000 };

interface DueItem {
  itemId: string;
  accountId: string;
  bankCode: string | null;
  kind: string | null;
  docKey: string | null;
  note: string | null;
  originalName: string | null;
  mime: string | null;
  storagePath: string | null;
}

export interface JudgeRunnerDeps {
  judge?: (input: DeskIntakeInput) => Promise<DeskIntakeJudgment>;
  /** A PDF upload's text per page; [] when it has none or cannot be read. */
  readPages?: (storagePath: string) => Promise<string[]>;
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
        const res = await judge(
          judgeInputFor(item, {
            banks: banks.get(item.accountId) ?? [],
            docTypes,
            pages,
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

export interface DemotionSummary {
  demoted: number;
  told: number;
  failed: number;
}

/**
 * The daily precision check (migration 350, design 7.3 step 5): SQL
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
