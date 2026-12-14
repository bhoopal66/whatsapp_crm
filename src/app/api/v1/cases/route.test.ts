// GET /api/v1/cases and /api/v1/cases/{id}: need cases:read, read as the
// key's creator through the case screens' own reads, and refuse a key
// whose creator is gone.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  inboxList: vi.fn(),
  readCaseForKey: vi.fn(),
  contactCaseIds: vi.fn(),
  restricted: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({ requireApiKey: m.requireApiKey }));
vi.mock('@/lib/cases/server', () => ({
  caseInbox: () => ({ list: m.inboxList }),
}));
vi.mock('@/lib/api/v1/case-read', async (orig) => ({
  ...(await orig<typeof import('@/lib/api/v1/case-read')>()),
  readCaseForKey: m.readCaseForKey,
  contactCaseIds: m.contactCaseIds,
  creatorSalesRestricted: m.restricted,
}));
vi.mock('@/lib/api/v1/deals', () => ({
  loadPeople: async () => ({
    userOfProfile: new Map(),
    nameOfUser: new Map([[AGENT, 'Omar']]),
  }),
}));

import { GET as LIST } from './route';
import { GET as ONE } from './[id]/route';
import { CaseInboxRefusedError } from '@/lib/cases/inbox';
import { encodeCaseCursor } from '@/lib/api/v1/cases';

const CREATOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CASE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const K = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const list = (q = '') => LIST(new Request(`http://x/api/v1/cases${q}`));
const one = (id: string) =>
  ONE(new Request(`http://x/api/v1/cases/${id}`), {
    params: Promise.resolve({ id }),
  });

const inboxRow = {
  caseId: CASE,
  stage: 'Approved',
  agentId: AGENT,
  coordinatorId: null,
  closedAt: null,
  openedAt: new Date('2026-12-01T00:00:00Z'),
  lastActivityAt: new Date('2026-12-02T00:00:00Z'),
  dueAt: null,
  documentsMissing: 1,
};
const fullCase = (closed: boolean) => ({
  case: {
    id: CASE,
    stage: closed ? 'Funded' : 'Approved',
    closedAt: closed ? new Date('2026-12-12T00:00:00Z') : null,
    openedAt: new Date('2026-12-01T00:00:00Z'),
    dueAt: null,
    agentId: AGENT,
    coordinatorId: null,
    outcome: closed ? 'Approved' : null,
  },
  checklist: { items: [], missing: [] },
});

beforeEach(() => {
  vi.clearAllMocks();
  m.requireApiKey.mockResolvedValue({
    accountId: 'acct',
    createdBy: CREATOR,
    supabase: {},
  });
  m.inboxList.mockResolvedValue({ rows: [inboxRow], nextCursor: null });
  m.restricted.mockResolvedValue(false);
});

describe('GET /api/v1/cases', () => {
  it('needs cases:read', async () => {
    await list();
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'cases:read'
    );
  });

  it("reads the case inbox as the key's creator, open cases by default", async () => {
    const res = await list('?limit=10');
    expect(res.status).toBe(200);
    expect(m.inboxList).toHaveBeenCalledWith(
      CREATOR,
      'acct',
      { includeClosed: false, snoozed: 'all' },
      { limit: 10, after: null }
    );
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      id: CASE,
      stage: 'Approved',
      open: true,
      agent: { user_id: AGENT, name: 'Omar' },
    });
    expect(body.meta.next_cursor).toBeNull();
  });

  it('passes filters and the cursor through, and returns the next one', async () => {
    const inboxCursor = '{"now":"2026-12-12 10:00:00+00"}';
    m.inboxList.mockResolvedValue({ rows: [], nextCursor: inboxCursor });
    const res = await list(
      `?bank=FAB&stage=Funded&include_closed=true&documents_missing=true&cursor=${encodeCaseCursor(inboxCursor)}`
    );
    expect(m.inboxList).toHaveBeenCalledWith(
      CREATOR,
      'acct',
      {
        includeClosed: true,
        snoozed: 'all',
        bank: 'FAB',
        stage: 'Funded',
        documentsMissing: true,
      },
      { limit: 50, after: inboxCursor }
    );
    expect((await res.json()).meta.next_cursor).toBe(
      encodeCaseCursor(inboxCursor)
    );
  });

  it('refuses a key whose creator was removed, reading nothing', async () => {
    m.requireApiKey.mockResolvedValue({ accountId: 'acct', createdBy: null });
    const res = await list();
    expect(res.status).toBe(403);
    expect(m.inboxList).not.toHaveBeenCalled();
  });

  it('refuses a creator whose department is kept out of cases, reading nothing', async () => {
    m.restricted.mockResolvedValue(true);
    const res = await list();
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('forbidden');
    expect(m.restricted).toHaveBeenCalledWith(
      {},
      { accountId: 'acct', userId: CREATOR }
    );
    expect(m.inboxList).not.toHaveBeenCalled();
    expect((await list(`?contact_id=${K}`)).status).toBe(403);
    expect(m.contactCaseIds).not.toHaveBeenCalled();
    expect(m.readCaseForKey).not.toHaveBeenCalled();
  });

  it.each([
    ['CURSOR_INVALID', 400],
    ['FILTER_INVALID', 400],
    ['NOT_ALLOWED', 403],
  ] as const)('maps the inbox refusal %s to %i', async (reason, status) => {
    m.inboxList.mockRejectedValue(new CaseInboxRefusedError(reason));
    expect((await list()).status).toBe(status);
  });

  it('is a 400 for a bad filter, before any read', async () => {
    expect((await list('?agent=x')).status).toBe(400);
    expect(m.inboxList).not.toHaveBeenCalled();
  });

  it("with contact_id, answers the customer's cases the creator can open, in full", async () => {
    const other = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    m.contactCaseIds.mockResolvedValue([CASE, other]);
    m.readCaseForKey.mockImplementation(async (_r, id) =>
      id === CASE ? fullCase(false) : null
    );
    const res = await list(`?contact_id=${K}`);
    expect(res.status).toBe(200);
    expect(m.contactCaseIds).toHaveBeenCalledWith({}, 'acct', K);
    expect(m.readCaseForKey).toHaveBeenCalledWith(
      { accountId: 'acct', userId: CREATOR },
      CASE
    );
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: CASE,
      documents: { required: 0 },
    });
    expect(m.inboxList).not.toHaveBeenCalled();
  });

  it('with contact_id, leaves closed cases out unless asked', async () => {
    m.contactCaseIds.mockResolvedValue([CASE]);
    m.readCaseForKey.mockResolvedValue(fullCase(true));
    expect((await (await list(`?contact_id=${K}`)).json()).data).toEqual([]);
    const all = await (
      await list(`?contact_id=${K}&include_closed=true`)
    ).json();
    expect(all.data[0]).toMatchObject({ outcome: 'Approved', open: false });
  });

  it('refuses contact_id with another filter', async () => {
    expect((await list(`?contact_id=${K}&bank=FAB`)).status).toBe(400);
    expect(m.contactCaseIds).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/cases/{id}', () => {
  it("reads the case as the key's creator", async () => {
    m.readCaseForKey.mockResolvedValue(fullCase(false));
    const res = await one(CASE);
    expect(res.status).toBe(200);
    expect(m.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'cases:read'
    );
    expect(m.readCaseForKey).toHaveBeenCalledWith(
      { accountId: 'acct', userId: CREATOR },
      CASE
    );
    expect((await res.json()).data).toMatchObject({ id: CASE, open: true });
  });

  it('is a 404 for a case the creator cannot open, and for a bad id', async () => {
    m.readCaseForKey.mockResolvedValue(null);
    expect((await one(CASE)).status).toBe(404);
    expect((await one('nope')).status).toBe(404);
  });

  it('refuses a key whose creator was removed', async () => {
    m.requireApiKey.mockResolvedValue({ accountId: 'acct', createdBy: null });
    expect((await one(CASE)).status).toBe(403);
    expect(m.readCaseForKey).not.toHaveBeenCalled();
  });

  it('refuses a creator whose department is kept out of cases, reading nothing', async () => {
    m.restricted.mockResolvedValue(true);
    expect((await one(CASE)).status).toBe(403);
    expect(m.restricted).toHaveBeenCalledWith(
      {},
      { accountId: 'acct', userId: CREATOR }
    );
    expect(m.readCaseForKey).not.toHaveBeenCalled();
  });
});
