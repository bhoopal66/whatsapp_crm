import { beforeEach, describe, expect, it, vi } from 'vitest';

const brain = vi.hoisted(() => ({
  record: vi.fn(async () => {}),
  after: [] as (() => unknown)[],
}));
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (cb: () => unknown) => {
    brain.after.push(cb);
  },
}));
vi.mock('@/lib/brain/sink', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain/sink')>()),
  brainSink: () => ({ record: brain.record }),
}));

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  get: vi.fn(),
  role: vi.fn(),
  list: vi.fn(),
  add: vi.fn(),
  supabaseAdmin: vi.fn(),
  listFiles: vi.fn(),
  fileReady: vi.fn(),
  specRows: vi.fn(),
  profile: vi.fn(),
}));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));
vi.mock('@/lib/cases/server', () => ({
  caseStore: () => ({ get: m.get, role: m.role }),
  caseNotesStore: () => ({ list: m.list, add: m.add }),
}));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: m.supabaseAdmin,
}));
vi.mock('@/lib/case-files/store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/case-files/store')>()),
  CaseFilesStore: class {
    constructor(readonly db: unknown) {}
    listFiles = m.listFiles;
    fileReady = m.fileReady;
    specRows = m.specRows;
  },
}));

import { UnauthorizedError } from '@/lib/auth/account';

import { GET, POST } from './route';

const C = '11111111-1111-4111-8111-111111111111';
const params = () => ({ params: Promise.resolve({ id: C }) });
const get = () => GET(new Request('http://x'), params());
const post = () => POST(new Request('http://x', { method: 'POST' }), params());

beforeEach(() => {
  vi.clearAllMocks();
  brain.after.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.profile.mockResolvedValue({ data: { full_name: 'Aisha Khan' } });
  m.getCurrentAccount.mockResolvedValue({
    userId: 'u-1',
    accountId: 'acct-1',
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({ eq: () => ({ maybeSingle: m.profile }) }),
        }),
      }),
    },
  });
  m.get.mockResolvedValue({
    id: C,
    accountId: 'acct-1',
    closedAt: null,
    contactId: 'k-1',
    bankCode: 'ADCB',
  });
  m.role.mockResolvedValue('coordinator');
  m.supabaseAdmin.mockReturnValue({});
  m.listFiles.mockResolvedValue([]);
  m.specRows.mockResolvedValue([]);
  m.fileReady.mockResolvedValue(true);
  m.list.mockResolvedValue([]);
  m.add.mockResolvedValue({ noteId: 'n-9', mentioned: [], ignored: [] });
});

describe('GET /api/cases/[id]/ready', () => {
  it('answers files, ready, spec and no sign-off', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      files: [],
      ready: true,
      spec: [],
      signOff: null,
      canSignOff: true,
    });
  });

  it('returns the newest sign-off note', async () => {
    m.list.mockResolvedValue([
      {
        id: 'n1',
        authorId: 'u-2',
        systemAuthor: null,
        body: 'Ready for submission - signed off by Omar',
        createdAt: new Date('2026-11-02T08:00:00Z'),
      },
      {
        id: 'n2',
        authorId: null,
        systemAuthor: 'system:files',
        body: 'Ready for submission - signed off by Robot',
        createdAt: new Date('2026-11-05T08:00:00Z'),
      },
    ]);
    const body = await (await get()).json();
    expect(body.signOff).toEqual({
      noteId: 'n1',
      name: 'Omar',
      at: '2026-11-02T08:00:00.000Z',
    });
  });

  it('says an agent may not sign off, and a closed case cannot be', async () => {
    m.role.mockResolvedValue('agent');
    expect((await (await get()).json()).canSignOff).toBe(false);
    m.role.mockResolvedValue('admin');
    m.get.mockResolvedValue({
      id: C,
      accountId: 'acct-1',
      closedAt: new Date(),
    });
    expect((await (await get()).json()).canSignOff).toBe(false);
  });

  it('answers 404 for another account and 401 without a session', async () => {
    m.get.mockResolvedValue({ id: C, accountId: 'other', closedAt: null });
    expect((await get()).status).toBe(404);
    expect(m.listFiles).not.toHaveBeenCalled();
    m.getCurrentAccount.mockRejectedValue(new UnauthorizedError());
    expect((await get()).status).toBe(401);
  });
});

describe('POST /api/cases/[id]/ready', () => {
  it('records the sign-off as a case note in the caller name', async () => {
    const res = await post();
    expect(res.status).toBe(201);
    expect(m.add).toHaveBeenCalledWith(
      C,
      'u-1',
      'Ready for submission - signed off by Aisha Khan'
    );
    const body = await res.json();
    expect(body.noteId).toBe('n-9');
    expect(body.signOff.name).toBe('Aisha Khan');
    for (const cb of brain.after) await cb();
    expect(brain.record).toHaveBeenCalledTimes(1);
  });

  it('refuses an agent with 403 and writes nothing', async () => {
    m.role.mockResolvedValue('agent');
    const res = await post();
    expect(res.status).toBe(403);
    expect(m.add).not.toHaveBeenCalled();
  });

  it('refuses while the case is not file ready (409)', async () => {
    m.fileReady.mockResolvedValue(false);
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('FILE_NOT_READY');
    expect(m.add).not.toHaveBeenCalled();
  });

  it('refuses a closed case (409)', async () => {
    m.get.mockResolvedValue({
      id: C,
      accountId: 'acct-1',
      closedAt: new Date(),
    });
    const res = await post();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('CASE_CLOSED');
    expect(m.add).not.toHaveBeenCalled();
  });

  it('falls back to a plain name when the profile has none', async () => {
    m.profile.mockResolvedValue({ data: null });
    await post();
    expect(m.add).toHaveBeenCalledWith(
      C,
      'u-1',
      'Ready for submission - signed off by a team member'
    );
  });
});
