/**
 * The `missing_docs` agent (phase 2), planning only: for each OPEN
 * `case_stage_docs_missing` finding (427), one internal case task per
 * document key it names ("Collect <label>"), while that document is
 * still requested or rejected. A key is skipped when the case already
 * has an unfinished task of that title, or the desk has an open document
 * task for it (`runDeskDocTasks`); the shared rules (`screenCandidates`)
 * do the rest. Never "Request missing documents" (it messages the
 * customer). Labels are the workspace's checklist labels; nothing here
 * is customer text. docs/agents/agent-work.md.
 */
import { MISSING_DOC_STATUSES } from '@/lib/change-checks/rules';
import { CASE_TASK_TITLE_MAX } from '@/lib/case-assist/tools';

import { REASON_MAX } from '../stored';

import {
  clip,
  screenCandidates,
  type Candidate,
  type ScreenInput,
} from './plan';

/** The change check this agent follows. */
export const MISSING_DOCS_CHECK = 'case_stage_docs_missing';

export interface MissingDocsFinding {
  id: string;
  case_id: string;
  created_at: string;
  /** 427's evidence: `{to_stage, doc_count, doc_keys}`. */
  evidence: unknown;
}

export interface MissingDocsInput extends Omit<ScreenInput, 'agent'> {
  findings: readonly MissingDocsFinding[];
  /** The cases' current checklist rows. */
  docs: readonly { case_id: string; doc_key: string; status: string }[];
  /** The checklist label of each case's doc keys (its bank and product). */
  labels: readonly { case_id: string; doc_key: string; label: string }[];
  /** Unfinished case tasks (open, blocked). */
  openTasks: readonly { case_id: string; title: string }[];
  /** Open desk document tasks, by the doc key of their file. */
  deskDocTasks: readonly { case_id: string; doc_key: string }[];
}

const words = (key: string) => key.replace(/_/g, ' ');

export function missingDocTitle(label: string): string {
  return clip(`Collect ${label}`, CASE_TASK_TITLE_MAX);
}

export function missingDocReason(toStage: string, label: string): string {
  return clip(
    `The case moved to ${toStage} while this checklist document was still missing: ${label}.`,
    REASON_MAX
  );
}

function evidenceOf(e: unknown): { toStage: string; keys: string[] } | null {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const x = e as Record<string, unknown>;
  const keys = Array.isArray(x.doc_keys)
    ? x.doc_keys.filter((k): k is string => typeof k === 'string' && k !== '')
    : [];
  const toStage = typeof x.to_stage === 'string' ? x.to_stage.trim() : '';
  return keys.length > 0 && toStage !== '' ? { toStage, keys } : null;
}

/** The proposals the agent makes in one workspace: oldest finding first. */
export function planMissingDocs(input: MissingDocsInput) {
  const missing = new Set(
    input.docs
      .filter((d) => MISSING_DOC_STATUSES.includes(d.status))
      .map((d) => `${d.case_id}:${d.doc_key}`)
  );
  const label = new Map(
    input.labels.map((l) => [`${l.case_id}:${l.doc_key}`, l.label.trim()])
  );
  const tasks = new Set(input.openTasks.map((t) => `${t.case_id}:${t.title}`));
  const desk = new Set(
    input.deskDocTasks.map((d) => `${d.case_id}:${d.doc_key}`)
  );

  const candidates: Candidate<'case_task_create'>[] = [];
  const findings = [...input.findings].sort(
    (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)
  );
  for (const f of findings) {
    const ev = evidenceOf(f.evidence);
    if (!ev) continue;
    for (const key of [...new Set(ev.keys)]) {
      const at = `${f.case_id}:${key}`;
      if (!missing.has(at) || desk.has(at)) continue;
      const name = label.get(at) || words(key);
      const title = missingDocTitle(name);
      if (tasks.has(`${f.case_id}:${title}`)) continue;
      candidates.push({
        caseId: f.case_id,
        tool: 'case_task_create',
        args: { caseId: f.case_id, title },
        reason: missingDocReason(ev.toStage, name),
        since: f.created_at,
      });
    }
  }
  return screenCandidates({ ...input, agent: 'missing_docs' }, candidates);
}
