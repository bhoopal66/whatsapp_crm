/**
 * The weekly precision check (migration 247): for every workspace with
 * the judgments switched on, `desk_jev_precision_all` computes how often
 * each question's STRONG answers matched what a person then decided,
 * over the last 7 days, per question version and bank. Below the
 * workspace's target (98%) with at least 20 decided Strong answers, the
 * SQL demotes that Strong band (it then shows as POSSIBLE) and returns
 * it here once; this raises one follow-up task for the desk lead
 * (232's desk_lead_for) through 085's system writer, which rings the
 * existing task_assigned bell. No new notification type.
 *
 * Never throws; a failure is only logged. Runs from the automations
 * cron (at most daily per process; the SQL and the task's source_ref
 * make extra runs harmless).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { createSystemTask } from '@/lib/tasks/system';

export interface PrecisionSummary {
  accounts: number;
  demoted: number;
  tasks: number;
  failed: number;
}

interface Demotion {
  question_id: string;
  question_version: string;
  bank_code: string;
  precision: number;
  strong_total: number;
}

/** ISO week, so one demotion asks once per week at most. */
export function isoWeek(d: Date): string {
  const t = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  );
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = t.getUTCFullYear();
  const w = Math.ceil(((+t - Date.UTC(y, 0, 1)) / 86_400_000 + 1) / 7);
  return `${y}w${String(w).padStart(2, '0')}`;
}

const QUESTION_WORDS: Record<string, string> = {
  j1_kind: 'upload kind',
  j2_bank: 'bank',
  j3_doc_type: 'document type',
  j4_case: 'case',
  j5_same_entity: 'same company',
  j6_asked_for: 'requested document',
  j7_legible: 'legible',
  j7_complete: 'complete',
  j8_licence_no: 'licence number',
  j8_expiry: 'expiry date',
  j8_legal_name: 'legal name',
  j9_rescan: 're-scan',
  j10_action: 'needs action',
  j10_urgency: 'urgency',
};

export function demotionTask(
  accountId: string,
  assignee: string | null,
  d: Demotion,
  target: number,
  now: Date
) {
  const what = QUESTION_WORDS[d.question_id] ?? d.question_id;
  const where =
    d.bank_code === '*'
      ? 'all banks'
      : d.bank_code === '-'
        ? 'uploads with no bank'
        : d.bank_code;
  const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
  return {
    accountId,
    kind: 'follow_up' as const,
    source: 'automation' as const,
    sourceRef: `desk_jev:${d.question_id}:${d.question_version}:${d.bank_code}:${isoWeek(now)}`,
    title: `Jev's "${what}" suggestions were demoted for ${where}`,
    note: `Strong answers were right ${pct(d.precision)} of ${d.strong_total} times in the last 7 days (target ${pct(target)}). They now show as Possible until an admin resets them in Settings > Case desk.`,
    assignedTo: assignee,
    meta: {
      desk_jev_question: d.question_id,
      desk_jev_version: d.question_version,
      desk_jev_bank: d.bank_code,
    },
  };
}

export async function runJevPrecision(
  db: SupabaseClient,
  createTask: typeof createSystemTask = createSystemTask,
  now: Date = new Date()
): Promise<PrecisionSummary | null> {
  let rows: { account_id: string; result: Record<string, unknown> }[];
  try {
    const { data, error } = await db.rpc('desk_jev_precision_all', {
      p_days: 7,
    });
    if (error) throw error;
    rows = (Array.isArray(data) ? data : []) as typeof rows;
  } catch (err) {
    const code = (err as { code?: string })?.code ?? '-';
    console.error(`[judge] weekly precision failed (${code})`);
    return null;
  }
  const summary: PrecisionSummary = {
    accounts: rows.length,
    demoted: 0,
    tasks: 0,
    failed: 0,
  };
  for (const r of rows) {
    if (!r || typeof r !== 'object' || typeof r.account_id !== 'string')
      continue;
    const res = r.result ?? {};
    const demoted = Array.isArray(res.demoted)
      ? (res.demoted as Demotion[])
      : [];
    const target = Number(res.target) || 0.98;
    const notify = typeof res.notify === 'string' ? res.notify : null;
    for (const d of demoted) {
      summary.demoted += 1;
      try {
        const t = await createTask(
          db,
          demotionTask(r.account_id, notify, d, target, now)
        );
        if (t.created) summary.tasks += 1;
      } catch (err) {
        summary.failed += 1;
        console.error(
          `[judge] demotion task failed: ${err instanceof Error ? err.name : typeof err}`
        );
      }
    }
  }
  return summary;
}
