// ============================================================
// Public API v1 — bank application cases (scope cases:read).
//
// Pure helpers for GET /api/v1/cases and GET /api/v1/cases/{id}: the
// filter parser, the cursor wrapper and the two serializers.
//
// Whose cases: a case is read AS THE KEY'S CREATOR, through the same
// reads the case screens use (case_inbox with them as the actor;
// loadCaseForCaller then their live case role). So a key never shows
// more cases than the person who minted it can open in the app today,
// and nothing once they are removed or lose their case role. That is
// stricter than the other v1 reads (a key sees the whole workspace's
// chats) on purpose: cases are bank applications, and `docs/cases.md`
// gives each one to named people only.
//
// What is never here: notes, the bank contact log, document files or
// their references, the customer's phone, the audit trail. Only the
// status a sales agent needs: bank, product, amount, stage, open or
// closed, the outcome, SLA, and which required documents are missing.
// ============================================================

import type { Case } from '@/lib/cases/types';
import type { CaseInboxFilters, CaseInboxRow } from '@/lib/cases/inbox';
import type { CaseChecklist } from '@/lib/cases/tools';
import type { People } from './deals';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CaseListFilters {
  bank?: string;
  stage?: string;
  /** An agent's user id. */
  agent?: string;
  contact_id?: string;
  /** Default false: open cases only ("open" is closed_at IS NULL). */
  include_closed: boolean;
  documents_missing?: boolean;
}

type Parsed =
  { ok: true; filters: CaseListFilters } | { ok: false; message: string };

const KEYS = [
  'bank',
  'stage',
  'agent',
  'contact_id',
  'include_closed',
  'documents_missing',
] as const;

function parseBool(v: string): boolean | null {
  return v === 'true' ? true : v === 'false' ? false : null;
}

/** The list filters, or the first problem as a 400 message. */
export function parseCaseFilters(params: URLSearchParams): Parsed {
  for (const key of KEYS)
    if (params.getAll(key).length > 1)
      return { ok: false, message: `'${key}' may be given once` };
  const filters: CaseListFilters = { include_closed: false };
  for (const key of ['bank', 'stage'] as const) {
    const v = params.get(key);
    if (v === null) continue;
    if (v.trim() === '' || v.length > 200)
      return { ok: false, message: `'${key}' must be 1-200 characters` };
    filters[key] = v.trim();
  }
  for (const key of ['agent', 'contact_id'] as const) {
    const v = params.get(key);
    if (v === null) continue;
    if (!UUID.test(v)) return { ok: false, message: `'${key}' must be a uuid` };
    filters[key] = v.toLowerCase();
  }
  for (const key of ['include_closed', 'documents_missing'] as const) {
    const v = params.get(key);
    if (v === null) continue;
    const b = parseBool(v);
    if (b === null)
      return { ok: false, message: `'${key}' must be true or false` };
    if (key === 'include_closed') filters.include_closed = b;
    else filters.documents_missing = b;
  }
  return { ok: true, filters };
}

/** The case inbox's own filters for a list request (contact_id aside). */
export function inboxFilters(f: CaseListFilters): CaseInboxFilters {
  const out: CaseInboxFilters = {
    includeClosed: f.include_closed,
    // A snoozed case is still the customer's case: a client sees it.
    snoozed: 'all',
  };
  if (f.bank) out.bank = f.bank;
  if (f.stage) out.stage = f.stage;
  if (f.agent) out.agent = f.agent;
  if (f.documents_missing !== undefined)
    out.documentsMissing = f.documents_missing;
  return out;
}

// The inbox's cursor is its own JSON text; v1 cursors are opaque, so it
// travels as base64url. A cursor that does not decode is the inbox's
// CURSOR_INVALID, which the route turns into a 400.

export function encodeCaseCursor(inboxCursor: string | null): string | null {
  return inboxCursor === null
    ? null
    : Buffer.from(inboxCursor, 'utf8').toString('base64url');
}

export function decodeCaseCursor(value: string | null): string | null {
  if (value === null || value === '') return null;
  if (value.length > 500 || !/^[A-Za-z0-9_-]+$/.test(value)) return '\u0000';
  return Buffer.from(value, 'base64url').toString('utf8');
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function person(people: People, userId: string | null) {
  if (!userId) return null;
  return { user_id: userId, name: people.nameOfUser.get(userId) ?? null };
}

/** One list item: a case's status line, as the case inbox shows it. */
export function serializeCaseRow(r: CaseInboxRow, people: People) {
  return {
    id: r.caseId,
    submission_ref: r.submissionRef,
    is_lead: r.isLead,
    contact: r.contactId ? { id: r.contactId, name: r.contactName } : null,
    bank: { code: r.bankCode, name: r.bankName },
    product: r.product,
    amount: r.amount,
    stage: r.stage,
    open: r.closedAt === null,
    closed_at: iso(r.closedAt),
    agent: person(people, r.agentId),
    coordinator: person(people, r.coordinatorId),
    priority: r.priority,
    sla_state: r.slaState,
    due_at: iso(r.dueAt),
    documents_missing: r.documentsMissing,
    customer_waiting: r.customerWaiting,
    bank_query_open: r.bankQueryOpen,
    opened_at: iso(r.openedAt),
    last_activity_at: iso(r.lastActivityAt),
  };
}

/** One case in full: its status, outcome and document checklist. */
export function serializeCase(
  c: Case,
  checklist: CaseChecklist,
  people: People
) {
  const received = checklist.items.filter((i) => i.status === 'received');
  return {
    id: c.id,
    submission_ref: c.submissionRef,
    ref_number: c.refNumber,
    is_lead: c.isLead,
    contact: c.contactId ? { id: c.contactId, name: c.contactName } : null,
    bank: { code: c.bankCode, name: c.bankName },
    product: c.product,
    amount: c.amount,
    stage: c.stage,
    open: c.closedAt === null,
    closed_at: iso(c.closedAt),
    // Approved: the win (set by closing at Funded, or by a close at
    // Approved before 2026-12-12); Unfunded, Declined, Withdrawn, Closed
    // otherwise; null while open.
    outcome: c.outcome,
    submission_status: c.submissionStatus,
    agent: person(people, c.agentId),
    coordinator: person(people, c.coordinatorId),
    priority: c.priority,
    sla_state: c.slaState,
    due_at: iso(c.dueAt),
    opened_at: iso(c.openedAt),
    documents: {
      // No bank or product on the case means no checklist, not
      // "nothing missing".
      has_checklist: checklist.items.length > 0,
      required: checklist.items.length,
      received: received.length,
      missing: checklist.items
        .filter((i) => i.status !== 'received')
        .map((i) => ({
          document: i.label,
          status: i.status ?? 'not_requested',
        })),
    },
  };
}
