// ------------------------------------------------------------
// What a chat is about, at a glance: its contact's open bank cases (each
// with the next thing it needs) and open deals, read in one batch per set
// of chat rows through the person's own access (RLS: a case they may
// read, a deal they may see). Display only.
//
// The next action mirrors the cases list's flags (case_inbox, 185):
//   bank query      stage = 'Query raised'
//   documents       the bank and product's required documents with no
//                   case_documents row 'received' (product compared
//                   trimmed, case-insensitive)
//   customer waits  a running SLA timer 'customer_reply'
//   overdue         a running SLA timer past its due_at
// Change one, change both.
// ------------------------------------------------------------

import { createClient } from '@/lib/supabase/client';

/** The one thing a case needs next, most pressing first. */
export type CaseNext =
  | { kind: 'bank_query' }
  | { kind: 'documents'; missing: number }
  | { kind: 'customer_waiting' }
  | { kind: 'overdue' };

export interface CaseRecord {
  id: string;
  /** 220's TC-YY-NNNNN-BBB, else 356's reference. */
  number: string | null;
  bankCode: string | null;
  stage: string;
  /**
   * Compass's own word for the case (its submission group's status), shown
   * in place of the stage as on every case screen (`caseStatusView`): most
   * cases still "To Submit" stand on the stage "Submitted". Null before
   * Compass sends one.
   */
  submissionStatus: string | null;
  openedAt: string | null;
  /** Null: nothing pressing (or the flags could not be read). */
  next: CaseNext | null;
}

export interface DealRecord {
  id: string;
  title: string;
  stageName: string | null;
  createdAt: string | null;
}

export interface ContactRecords {
  /** Most pressing first, then newest. */
  cases: CaseRecord[];
  /** Newest first. */
  deals: DealRecord[];
}

/** The one chip a row has room for: a case first, else a deal. */
export type PrimaryRecord =
  | { kind: 'case'; record: CaseRecord; more: number }
  | { kind: 'deal'; record: DealRecord; more: number };

/** 185: `bank_query_open` is this stage. */
export const BANK_QUERY_STAGE = 'Query raised';

/** What the next-action rule reads about one case. */
export interface CaseFacts {
  stage: string;
  /** The case's running SLA timers. */
  timers: readonly { timer: string; dueAt: string | null }[];
  missingDocs: number;
}

/** The next action: bank query, documents, customer waiting, overdue. */
export function caseNextAction(f: CaseFacts, now: Date): CaseNext | null {
  if (f.stage === BANK_QUERY_STAGE) return { kind: 'bank_query' };
  if (f.missingDocs > 0) return { kind: 'documents', missing: f.missingDocs };
  if (f.timers.some((t) => t.timer === 'customer_reply'))
    return { kind: 'customer_waiting' };
  if (
    f.timers.some((t) => {
      const due = t.dueAt ? Date.parse(t.dueAt) : NaN;
      return !Number.isNaN(due) && now.getTime() >= due;
    })
  )
    return { kind: 'overdue' };
  return null;
}

const norm = (s: string | null) => (s ?? '').trim().toLowerCase();

/**
 * 185's documents-missing count: the requirements of the case's bank and
 * product with no received document of that key on the case.
 */
export function missingDocCount(
  requirements: readonly {
    bankCode: string;
    product: string;
    docKey: string;
  }[],
  bankCode: string | null,
  product: string | null,
  receivedKeys: ReadonlySet<string>
): number {
  // 185 compares lower(btrim(product)): a NULL product matches nothing.
  if (!bankCode || product === null) return 0;
  return requirements.filter(
    (r) =>
      r.bankCode === bankCode &&
      norm(r.product) === norm(product) &&
      !receivedKeys.has(r.docKey)
  ).length;
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v : null;

const newestFirst = (a: string | null, b: string | null) =>
  (b ?? '').localeCompare(a ?? '');

/** Bank query first, then documents, customer waiting, overdue, none. */
const URGENCY: Record<CaseNext['kind'] | 'none', number> = {
  bank_query: 0,
  documents: 1,
  customer_waiting: 2,
  overdue: 3,
  none: 4,
};

/** Rows of the flag reads, for `groupRecords`. */
export interface FlagRows {
  timers: unknown;
  received: unknown;
  requirements: unknown;
}

/**
 * Group the reads by contact. A malformed row is dropped; every contact
 * asked for gets an entry, empty when it has nothing open, so it is not
 * asked again. `flags` null: the flag reads failed, so no next action.
 */
export function groupRecords(
  contactIds: readonly string[],
  caseRows: unknown,
  dealRows: unknown,
  flags: FlagRows | null,
  now: Date
): Map<string, ContactRecords> {
  const rows = (v: unknown) =>
    (Array.isArray(v) ? v : []) as Record<string, unknown>[];
  const timers = new Map<string, { timer: string; dueAt: string | null }[]>();
  const received = new Map<string, Set<string>>();
  const requirements: { bankCode: string; product: string; docKey: string }[] =
    [];
  if (flags) {
    for (const r of rows(flags.timers)) {
      const id = str(r.case_id);
      const timer = str(r.timer);
      if (!id || !timer) continue;
      if (!timers.has(id)) timers.set(id, []);
      timers.get(id)!.push({ timer, dueAt: str(r.due_at) });
    }
    for (const r of rows(flags.received)) {
      const id = str(r.case_id);
      const key = str(r.doc_key);
      if (!id || !key) continue;
      if (!received.has(id)) received.set(id, new Set());
      received.get(id)!.add(key);
    }
    for (const r of rows(flags.requirements)) {
      const bankCode = str(r.bank_code);
      const docKey = str(r.doc_key);
      if (!bankCode || !docKey || typeof r.product !== 'string') continue;
      requirements.push({ bankCode, product: r.product, docKey });
    }
  }

  const out = new Map<string, ContactRecords>();
  for (const id of contactIds) out.set(id, { cases: [], deals: [] });
  for (const r of rows(caseRows)) {
    const contact = str(r.contact_id);
    const id = str(r.id);
    const stage = str(r.stage);
    if (!contact || !id || !stage || !out.has(contact)) continue;
    const bankCode = str(r.bank_code);
    const group = (r.group ?? null) as Record<string, unknown> | null;
    out.get(contact)!.cases.push({
      id,
      number: str(r.case_number) ?? str(r.ref_number),
      bankCode,
      stage,
      submissionStatus: group ? str(group.submission_status) : null,
      openedAt: str(r.opened_at),
      next: flags
        ? caseNextAction(
            {
              stage,
              timers: timers.get(id) ?? [],
              missingDocs: missingDocCount(
                requirements,
                bankCode,
                str(r.product),
                received.get(id) ?? new Set()
              ),
            },
            now
          )
        : null,
    });
  }
  for (const r of rows(dealRows)) {
    const contact = str(r.contact_id);
    const id = str(r.id);
    const title = str(r.title);
    if (!contact || !id || !title || !out.has(contact)) continue;
    const stage = (r.stage ?? null) as Record<string, unknown> | null;
    out.get(contact)!.deals.push({
      id,
      title,
      stageName: stage ? str(stage.name) : null,
      createdAt: str(r.created_at),
    });
  }
  for (const rec of out.values()) {
    rec.cases.sort(
      (a, b) =>
        URGENCY[a.next?.kind ?? 'none'] - URGENCY[b.next?.kind ?? 'none'] ||
        newestFirst(a.openedAt, b.openedAt)
    );
    rec.deals.sort((a, b) => newestFirst(a.createdAt, b.createdAt));
  }
  return out;
}

/** The row's chip: the most pressing open case, else the newest deal. */
export function primaryRecord(
  rec: ContactRecords | null | undefined
): PrimaryRecord | null {
  if (!rec) return null;
  const total = rec.cases.length + rec.deals.length;
  if (rec.cases[0])
    return { kind: 'case', record: rec.cases[0], more: total - 1 };
  if (rec.deals[0])
    return { kind: 'deal', record: rec.deals[0], more: total - 1 };
  return null;
}

/** Where a case chip opens: the documents tab when that is what it needs. */
export function caseHref(c: Pick<CaseRecord, 'id' | 'next'>): string {
  const base = `/cases/${encodeURIComponent(c.id)}`;
  return c.next?.kind === 'documents' ? `${base}?tab=documents` : base;
}

/** PostgREST's `in` list stays short: ids are read 100 at a time. */
const CHUNK = 100;

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK)
    out.push(items.slice(i, i + CHUNK));
  return out;
}

async function all(
  reads: PromiseLike<{ data: unknown; error: unknown }>[]
): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const r of await Promise.all(reads)) {
    if (r.error) throw r.error;
    out.push(...(Array.isArray(r.data) ? r.data : []));
  }
  return out;
}

/**
 * Read the open cases and open deals of these contacts, as the person may
 * see them, then the cases' flags. Rejects when the case or deal read
 * fails (the caller shows no chips); a failed flag read only drops the
 * next action.
 */
export async function fetchContactRecords(
  contactIds: readonly string[],
  now: Date = new Date()
): Promise<Map<string, ContactRecords>> {
  const ids = [...new Set(contactIds)];
  const db = createClient();
  const [cases, deals] = await Promise.all([
    all(
      chunks(ids).map((chunk) =>
        db
          .from('cases')
          .select(
            'id, contact_id, case_number, ref_number, bank_code, product, stage, opened_at, group:submission_groups(submission_status)'
          )
          .in('contact_id', chunk)
          .is('closed_at', null)
      )
    ),
    all(
      chunks(ids).map((chunk) =>
        db
          .from('deals')
          .select(
            'id, contact_id, title, status, created_at, stage:pipeline_stages(name)'
          )
          .in('contact_id', chunk)
          .not('status', 'in', '(won,lost)')
      )
    ),
  ]);
  const caseIds = (cases as Record<string, unknown>[]).flatMap((r) =>
    typeof r.id === 'string' ? [r.id] : []
  );
  const banks = [
    ...new Set(
      (cases as Record<string, unknown>[]).flatMap((r) =>
        typeof r.bank_code === 'string' ? [r.bank_code] : []
      )
    ),
  ];
  let flags: FlagRows | null = { timers: [], received: [], requirements: [] };
  if (caseIds.length > 0) {
    try {
      const [timers, received, requirements] = await Promise.all([
        all(
          chunks(caseIds).map((chunk) =>
            db
              .from('case_sla_timers')
              .select('case_id, timer, due_at')
              .in('case_id', chunk)
              .is('stopped_at', null)
          )
        ),
        all(
          chunks(caseIds).map((chunk) =>
            db
              .from('case_documents')
              .select('case_id, doc_key')
              .in('case_id', chunk)
              .eq('status', 'received')
          )
        ),
        banks.length > 0
          ? all(
              chunks(banks).map((chunk) =>
                db
                  .from('case_doc_requirements')
                  .select('bank_code, product, doc_key')
                  .in('bank_code', chunk)
              )
            )
          : Promise.resolve([]),
      ]);
      flags = { timers, received, requirements };
    } catch {
      flags = null;
    }
  }
  return groupRecords(ids, cases, deals, flags, now);
}
