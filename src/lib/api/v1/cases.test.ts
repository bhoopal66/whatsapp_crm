// lib/api/v1/cases.ts: the filter parser, the cursor wrapper and the
// serializers (only status fields; no file references).
import { describe, expect, it } from 'vitest';

import {
  decodeCaseCursor,
  encodeCaseCursor,
  inboxFilters,
  parseCaseFilters,
  serializeCase,
  serializeCaseRow,
} from './cases';
import type { Case } from '@/lib/cases/types';
import type { CaseInboxRow } from '@/lib/cases/inbox';

const U = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const p = (q: string) => parseCaseFilters(new URLSearchParams(q));
const people = {
  userOfProfile: new Map<string, string>(),
  nameOfUser: new Map<string, string | null>([[U, 'Omar']]),
};

describe('parseCaseFilters', () => {
  it('defaults to open cases only', () => {
    expect(p('')).toEqual({ ok: true, filters: { include_closed: false } });
  });

  it('reads every filter', () => {
    expect(
      p(
        `bank=FAB&stage=Approved&agent=${U.toUpperCase()}&contact_id=${U}&include_closed=true&documents_missing=false`
      )
    ).toEqual({
      ok: true,
      filters: {
        bank: 'FAB',
        stage: 'Approved',
        agent: U,
        contact_id: U,
        include_closed: true,
        documents_missing: false,
      },
    });
  });

  it.each([
    ['agent=nope', "'agent' must be a uuid"],
    ['contact_id=1', "'contact_id' must be a uuid"],
    ['include_closed=yes', "'include_closed' must be true or false"],
    ['documents_missing=1', "'documents_missing' must be true or false"],
    ['bank=%20', "'bank' must be 1-200 characters"],
    ['stage=a&stage=b', "'stage' may be given once"],
  ])('refuses %s', (q, message) => {
    expect(p(q)).toEqual({ ok: false, message });
  });
});

describe('inboxFilters', () => {
  it("maps to the case inbox's filters and shows snoozed cases", () => {
    expect(
      inboxFilters({
        include_closed: true,
        bank: 'FAB',
        stage: 'Funded',
        agent: U,
        documents_missing: true,
      })
    ).toEqual({
      includeClosed: true,
      snoozed: 'all',
      bank: 'FAB',
      stage: 'Funded',
      agent: U,
      documentsMissing: true,
    });
  });
});

describe('case cursor', () => {
  it('round-trips the inbox cursor', () => {
    const inbox = '{"now":"2026-12-12 10:00:00.123456+00","k":[1,2]}';
    const v1 = encodeCaseCursor(inbox)!;
    expect(v1).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCaseCursor(v1)).toBe(inbox);
    expect(encodeCaseCursor(null)).toBeNull();
    expect(decodeCaseCursor(null)).toBeNull();
  });

  it('turns a malformed cursor into one the inbox refuses', () => {
    expect(() => JSON.parse(decodeCaseCursor('not a cursor!')!)).toThrow();
  });
});

const row = {
  caseId: 'c1',
  bankCode: 'FAB',
  bankName: 'First Abu Dhabi Bank',
  stage: 'Approved',
  agentId: U,
  coordinatorId: null,
  priority: 'normal',
  dueAt: null,
  slaState: 'on_track',
  overdueRank: { slaOverdueMinutes: 0, overdueTasks: 0 },
  customerWaiting: false,
  documentsMissing: 2,
  bankQueryOpen: false,
  lastActivityAt: new Date('2026-12-12T08:00:00Z'),
  lastTouchedBy: null,
  openTaskOverdueCount: 0,
  submissionRef: 'S-1',
  isLead: false,
  contactId: 'k1',
  contactName: 'Sara',
  product: 'Personal loan',
  amount: '50000.00',
  openedAt: new Date('2026-12-01T08:00:00Z'),
  closedAt: null,
  snoozedUntil: null,
  snoozeExpired: false,
} as unknown as CaseInboxRow;

describe('serializeCaseRow', () => {
  it('is the status line, with the agent by name', () => {
    expect(serializeCaseRow(row, people)).toMatchObject({
      id: 'c1',
      stage: 'Approved',
      open: true,
      closed_at: null,
      agent: { user_id: U, name: 'Omar' },
      coordinator: null,
      documents_missing: 2,
      contact: { id: 'k1', name: 'Sara' },
      bank: { code: 'FAB', name: 'First Abu Dhabi Bank' },
    });
  });
});

describe('serializeCase', () => {
  const c = {
    id: 'c1',
    submissionRef: 'S-1',
    refNumber: 'SUB-26-00001',
    isLead: false,
    contactId: 'k1',
    contactName: 'Sara',
    bankCode: 'FAB',
    bankName: 'FAB',
    product: 'Personal loan',
    amount: '50000.00',
    stage: 'Funded',
    closedAt: new Date('2026-12-12T09:00:00Z'),
    outcome: 'Approved',
    submissionStatus: 'FUNDED',
    agentId: U,
    coordinatorId: null,
    priority: 'normal',
    slaState: null,
    dueAt: null,
    openedAt: new Date('2026-12-01T08:00:00Z'),
  } as unknown as Case;
  const item = (label: string, status: string | null) => ({
    docKey: label,
    label,
    position: 0,
    status,
    fileRef: status === 'received' ? 'secret/path.pdf' : null,
    updatedBy: null,
    updatedAt: null,
  });

  it('lists the missing documents and never a file reference', () => {
    const out = serializeCase(
      c,
      {
        items: [
          item('Passport', 'received'),
          item('Salary certificate', 'rejected'),
          item('Bank statement', null),
        ] as never,
        missing: [],
      },
      people
    );
    expect(out).toMatchObject({
      open: false,
      outcome: 'Approved',
      stage: 'Funded',
      documents: {
        has_checklist: true,
        required: 3,
        received: 1,
        missing: [
          { document: 'Salary certificate', status: 'rejected' },
          { document: 'Bank statement', status: 'not_requested' },
        ],
      },
    });
    expect(JSON.stringify(out)).not.toContain('secret/path.pdf');
  });

  it('says when a case has no checklist', () => {
    expect(
      serializeCase(c, { items: [], missing: [] }, people).documents
    ).toEqual({ has_checklist: false, required: 0, received: 0, missing: [] });
  });
});
