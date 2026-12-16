// ------------------------------------------------------------
// What a chat is about, at a glance (the Accordee-style record chip): its
// contact's open bank cases and open deals, read in one batch per page of
// the chat list through the person's own access (RLS: a case they may
// read, a deal they may see). Display only; the row never links from it
// (the row is a button), the thread header does.
// ------------------------------------------------------------

import { createClient } from '@/lib/supabase/client';

export interface CaseRecord {
  id: string;
  /** 220's TC-YY-NNNNN-BBB, else 356's reference. */
  number: string | null;
  bankCode: string | null;
  stage: string;
  openedAt: string | null;
}

export interface DealRecord {
  id: string;
  title: string;
  stageName: string | null;
  createdAt: string | null;
}

export interface ContactRecords {
  /** Newest first. */
  cases: CaseRecord[];
  /** Newest first. */
  deals: DealRecord[];
}

/** The one chip a row has room for: a case first, else a deal. */
export type PrimaryRecord =
  | { kind: 'case'; record: CaseRecord; more: number }
  | { kind: 'deal'; record: DealRecord; more: number };

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v : null;

const newestFirst = (a: string | null, b: string | null) =>
  (b ?? '').localeCompare(a ?? '');

/**
 * Group the rows of the two reads by contact. A malformed row is
 * dropped; every contact asked for gets an entry, empty when it has
 * nothing open, so it is not asked again.
 */
export function groupRecords(
  contactIds: readonly string[],
  caseRows: unknown,
  dealRows: unknown
): Map<string, ContactRecords> {
  const out = new Map<string, ContactRecords>();
  for (const id of contactIds) out.set(id, { cases: [], deals: [] });
  for (const raw of Array.isArray(caseRows) ? caseRows : []) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const contact = str(r.contact_id);
    const id = str(r.id);
    const stage = str(r.stage);
    if (!contact || !id || !stage || !out.has(contact)) continue;
    out.get(contact)!.cases.push({
      id,
      number: str(r.case_number) ?? str(r.ref_number),
      bankCode: str(r.bank_code),
      stage,
      openedAt: str(r.opened_at),
    });
  }
  for (const raw of Array.isArray(dealRows) ? dealRows : []) {
    const r = (raw ?? {}) as Record<string, unknown>;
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
    rec.cases.sort((a, b) => newestFirst(a.openedAt, b.openedAt));
    rec.deals.sort((a, b) => newestFirst(a.createdAt, b.createdAt));
  }
  return out;
}

/** The row's chip: the newest open case, else the newest open deal. */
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

/** PostgREST's `in` list stays short: ids are read 100 at a time. */
const CHUNK = 100;

/**
 * Read the open cases and open deals of these contacts, as the person
 * may see them. Rejects on a failed read; the caller shows no chips.
 */
export async function fetchContactRecords(
  contactIds: readonly string[]
): Promise<Map<string, ContactRecords>> {
  const ids = [...new Set(contactIds)];
  const db = createClient();
  const cases: unknown[] = [];
  const deals: unknown[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const [c, d] = await Promise.all([
      db
        .from('cases')
        .select(
          'id, contact_id, case_number, ref_number, bank_code, stage, opened_at'
        )
        .in('contact_id', chunk)
        .is('closed_at', null),
      db
        .from('deals')
        .select(
          'id, contact_id, title, status, created_at, stage:pipeline_stages(name)'
        )
        .in('contact_id', chunk)
        .not('status', 'in', '(won,lost)'),
    ]);
    if (c.error) throw c.error;
    if (d.error) throw d.error;
    cases.push(...(c.data ?? []));
    deals.push(...(d.data ?? []));
  }
  return groupRecords(ids, cases, deals);
}
