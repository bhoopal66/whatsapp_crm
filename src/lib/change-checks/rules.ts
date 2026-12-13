/**
 * The change checker's rules (427): pure functions over plain rows, no I/O.
 * Each rule's `check` answers a finding for one changed row, or null; its
 * `stillFails` answers whether an open finding's problem is still there
 * (false: the runner marks it resolved).
 *
 * Findings hold no text: ids, codes (doc keys), stage names and dates only
 * (427's evidence rule). Every row a rule reads must be in the changed
 * row's own workspace and case; a row from anywhere else is ignored
 * (the cases tenancy rule, docs/agents/cases.md).
 */
import { FINAL_STAGES } from '@/lib/cases/types';

import type { ChangeCheckKey } from './keys';

/** The changed row a finding is about (427's `source_table`). */
export type ChangeSourceTable = 'case_stage_history' | 'case_document_files';

export interface ChangeFinding {
  checkKey: ChangeCheckKey;
  accountId: string;
  caseId: string;
  sourceTable: ChangeSourceTable;
  sourceId: string;
  /** Auth user id of who made the change; null when no person did. */
  makerUserId: string | null;
  evidence: Record<string, unknown>;
}

// ---------- the rows the rules read ----------

/** A case_stage_history row. */
export interface StageChangeRow {
  id: number | string;
  account_id: string;
  case_id: string;
  to_stage: string;
  actor_id: string | null;
  changed_at: string;
}

/** A case_documents row (the case's checklist). */
export interface CaseDocumentRow {
  account_id: string;
  case_id: string;
  doc_key: string;
  status: string;
  updated_at: string;
}

/**
 * A change_check_stage_docs row (427): the checklist doc keys requested
 * or rejected at the moment of one move to Approved or Funded, taken by a
 * trigger on case_stage_history. A move written before 427 has none.
 */
export interface StageDocsSnapshotRow {
  history_id: number | string;
  account_id: string;
  case_id: string;
  doc_keys: string[] | null;
}

/** A case_tasks row. */
export interface CaseTaskRow {
  id: string;
  account_id: string;
  case_id: string;
  status: string;
  created_at: string;
}

/**
 * A case_task_status_log row (123): one per status a task took, the
 * first 'open' included (case_task_create and 214's rule task both log
 * it), append-only.
 */
export interface CaseTaskStatusLogRow {
  id: number | string;
  account_id: string;
  case_id: string;
  task_id: string;
  to_status: string;
  changed_at: string;
}

/** A case_document_files row (181). */
export interface CaseFileRow {
  id: string;
  account_id: string;
  case_id: string;
  customer_document_id: string | null;
  doc_key: string | null;
  status: string;
  expires_on: string | null;
  passed_at: string | null;
  /** NULL when the intake classified it (`classified_system`). */
  classified_by: string | null;
  registered_by: string | null;
}

/** The parts of a cases row the file rules read. */
export interface CaseContactRow {
  id: string;
  account_id: string;
  contact_id: string | null;
}

/** The parts of a customer_documents row the file rules read. */
export interface CustomerDocumentRow {
  id: string;
  account_id: string;
  contact_id: string | null;
}

// ---------- shared ----------

/** Stages that need every document in: Approved (still open) and Funded. */
export const DOCS_REQUIRED_STAGES: readonly string[] = ['Approved', 'Funded'];
/** A checklist document not in yet. */
export const MISSING_DOC_STATUSES: readonly string[] = [
  'requested',
  'rejected',
];
/** A task not finished. */
export const UNFINISHED_TASK_STATUSES: readonly string[] = ['open', 'blocked'];
/**
 * Ids listed in evidence at most: 427 caps evidence at 4,000 bytes, and
 * a doc key is up to 64 characters.
 */
export const EVIDENCE_LIST_MAX = 40;

/** The stage changes either stage rule looks at. */
export const CHECKED_STAGES: readonly string[] = [
  ...new Set([...DOCS_REQUIRED_STAGES, ...FINAL_STAGES]),
];

const ms = (iso: string) => Date.parse(iso);

const sameCase = (
  row: { account_id: string; case_id: string },
  change: { account_id: string; case_id: string }
) => row.account_id === change.account_id && row.case_id === change.case_id;

const stringList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

const DUBAI_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dubai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** An instant's calendar date in Dubai, `YYYY-MM-DD`; null if unreadable. */
export function dubaiDate(iso: string): string | null {
  const t = ms(iso);
  return Number.isFinite(t) ? DUBAI_DATE.format(new Date(t)) : null;
}

// ---------- case_stage_docs_missing ----------

/**
 * A move to Approved or Funded while a checklist document was requested
 * or rejected at that moment. The move's own record (427's trigger,
 * `snapshots`) says which; a later request, re-request or rejection does
 * not change it. A move with no record (written before 427) falls back
 * to the documents as they are now, counting only one whose status was
 * set at or before the move: that misses a document re-requested since
 * (its `updated_at` moved), never invents one. Maker: the history row's
 * actor.
 */
export const stageDocsMissing = {
  check(
    change: StageChangeRow,
    docs: readonly CaseDocumentRow[],
    snapshots: readonly StageDocsSnapshotRow[] = []
  ): ChangeFinding | null {
    if (!DOCS_REQUIRED_STAGES.includes(change.to_stage)) return null;
    const snapshot = snapshots.find(
      (s) => String(s.history_id) === String(change.id) && sameCase(s, change)
    );
    const at = ms(change.changed_at);
    const missing = snapshot
      ? [...new Set(stringList(snapshot.doc_keys))].sort()
      : docs
          .filter(
            (d) =>
              sameCase(d, change) &&
              MISSING_DOC_STATUSES.includes(d.status) &&
              ms(d.updated_at) <= at
          )
          .map((d) => d.doc_key)
          .sort();
    if (missing.length === 0) return null;
    return {
      checkKey: 'case_stage_docs_missing',
      accountId: change.account_id,
      caseId: change.case_id,
      sourceTable: 'case_stage_history',
      sourceId: String(change.id),
      makerUserId: change.actor_id,
      evidence: {
        to_stage: change.to_stage,
        doc_count: missing.length,
        doc_keys: missing.slice(0, EVIDENCE_LIST_MAX),
      },
    };
  },

  /** Is any document the finding named still requested or rejected? */
  stillFails(
    finding: { accountId: string; caseId: string; evidence: unknown },
    docs: readonly CaseDocumentRow[]
  ): boolean {
    const keys = stringList(
      (finding.evidence as Record<string, unknown> | null)?.doc_keys
    );
    return docs.some(
      (d) =>
        d.account_id === finding.accountId &&
        d.case_id === finding.caseId &&
        keys.includes(d.doc_key) &&
        MISSING_DOC_STATUSES.includes(d.status)
    );
  },
};

// ---------- case_final_open_tasks ----------

/**
 * A move to a final stage (FINAL_STAGES: Funded, Unfunded, Declined,
 * Withdrawn, Closed; Approved is open) while a task was open or blocked
 * at that moment: its status then is the last `case_task_status_log` row
 * at or before the move (the same instant counts; on a tie of times the
 * later row id). A task with no row by then did not exist yet; one done
 * then and reopened since is not the maker's. Maker: the history row's
 * actor.
 */
export const finalOpenTasks = {
  check(
    change: StageChangeRow,
    log: readonly CaseTaskStatusLogRow[]
  ): ChangeFinding | null {
    if (!FINAL_STAGES.includes(change.to_stage)) return null;
    const at = ms(change.changed_at);
    const last = new Map<string, CaseTaskStatusLogRow>();
    for (const l of log) {
      const t = ms(l.changed_at);
      if (!sameCase(l, change) || !(t <= at)) continue;
      const prev = last.get(l.task_id);
      const pt = prev ? ms(prev.changed_at) : -Infinity;
      if (!prev || t > pt || (t === pt && Number(l.id) > Number(prev.id))) {
        last.set(l.task_id, l);
      }
    }
    const open = [...last.values()]
      .filter((l) => UNFINISHED_TASK_STATUSES.includes(l.to_status))
      .map((l) => l.task_id)
      .sort();
    if (open.length === 0) return null;
    return {
      checkKey: 'case_final_open_tasks',
      accountId: change.account_id,
      caseId: change.case_id,
      sourceTable: 'case_stage_history',
      sourceId: String(change.id),
      makerUserId: change.actor_id,
      evidence: {
        to_stage: change.to_stage,
        task_count: open.length,
        task_ids: open.slice(0, EVIDENCE_LIST_MAX),
      },
    };
  },

  /** Is any task the finding named still open or blocked now? */
  stillFails(
    finding: { accountId: string; caseId: string; evidence: unknown },
    tasks: readonly CaseTaskRow[]
  ): boolean {
    const ids = stringList(
      (finding.evidence as Record<string, unknown> | null)?.task_ids
    );
    return tasks.some(
      (t) =>
        t.account_id === finding.accountId &&
        t.case_id === finding.caseId &&
        ids.includes(t.id) &&
        UNFINISHED_TASK_STATUSES.includes(t.status)
    );
  },
};

// ---------- case_file_wrong_contact ----------

/**
 * A customer document filed to a case whose customer is someone else:
 * both contacts known and different. A superseded file no longer counts
 * for the case. Maker: who registered the file.
 */
export const fileWrongContact = {
  check(
    file: CaseFileRow,
    caseRow: CaseContactRow | null,
    doc: CustomerDocumentRow | null
  ): ChangeFinding | null {
    if (file.status === 'superseded' || !file.customer_document_id) {
      return null;
    }
    if (
      !caseRow ||
      caseRow.id !== file.case_id ||
      caseRow.account_id !== file.account_id ||
      !doc ||
      doc.id !== file.customer_document_id ||
      doc.account_id !== file.account_id
    ) {
      return null;
    }
    if (!caseRow.contact_id || !doc.contact_id) return null;
    if (caseRow.contact_id === doc.contact_id) return null;
    return {
      checkKey: 'case_file_wrong_contact',
      accountId: file.account_id,
      caseId: file.case_id,
      sourceTable: 'case_document_files',
      sourceId: file.id,
      makerUserId: file.registered_by,
      evidence: {
        file_id: file.id,
        doc_key: file.doc_key,
        case_contact_id: caseRow.contact_id,
        document_contact_id: doc.contact_id,
      },
    };
  },

  /** The same rule on the rows as they are now; a removed file has cleared. */
  stillFails(
    file: CaseFileRow | null,
    caseRow: CaseContactRow | null,
    doc: CustomerDocumentRow | null
  ): boolean {
    return file !== null && fileWrongContact.check(file, caseRow, doc) !== null;
  },
};

// ---------- case_file_expired_passed ----------

/**
 * A file passed although its expiry date is before the day it passed
 * (Asia/Dubai). Maker: the person who classified it; an intake
 * classification (181's `classified_system`, `classified_by` NULL) falls
 * back to who registered the file.
 */
export const fileExpiredPassed = {
  check(file: CaseFileRow): ChangeFinding | null {
    if (file.status !== 'passed' || !file.expires_on || !file.passed_at) {
      return null;
    }
    const passedOn = dubaiDate(file.passed_at);
    if (!passedOn || !(file.expires_on < passedOn)) return null;
    return {
      checkKey: 'case_file_expired_passed',
      accountId: file.account_id,
      caseId: file.case_id,
      sourceTable: 'case_document_files',
      sourceId: file.id,
      makerUserId: file.classified_by ?? file.registered_by,
      evidence: {
        file_id: file.id,
        doc_key: file.doc_key,
        expires_on: file.expires_on,
        passed_at: file.passed_at,
      },
    };
  },

  /** Still passed and still expired; a removed or re-checked file has cleared. */
  stillFails(file: CaseFileRow | null): boolean {
    return file !== null && fileExpiredPassed.check(file) !== null;
  },
};
