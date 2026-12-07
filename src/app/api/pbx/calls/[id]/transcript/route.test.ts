// Reading a call's transcript follows playing its recording: a call the
// caller cannot see is 404, below an agent is 403, and text is sent only
// after the access log accepted the read (the playable rule).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { createFakeDb, type FakeDb } from '@/lib/pbx/__tests__/fake-db';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  service: null as unknown,
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'Forbidden' }, { status: 403 })
  ),
}));
vi.mock('@/lib/pbx/admin', async (orig) => ({
  ...(await orig<typeof import('@/lib/pbx/admin')>()),
  pbxServiceDb: () => mocks.service,
}));

import { POST } from './route';

const A = '00000000-0000-4000-8000-00000000000a';
const CALL = '00000000-0000-4000-8000-000000000001';
const HIDDEN = '00000000-0000-4000-8000-000000000002';
const call = (id: string) => ({
  id,
  account_id: A,
  recording_state: 'fetched',
  started_at: '2026-10-12T08:00:00.000Z',
  contact_id: null,
  remote_number: '971501234567',
});
let rls: FakeDb;
let service: FakeDb;
let reviewer = false;

function as(role: AccountRole) {
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min)) throw new Error('Insufficient role');
    return { accountId: A, userId: 'user-1', role, supabase: rls.db };
  });
}

function setup(transcript: Record<string, unknown> | null) {
  rls = createFakeDb(
    { calls: [call(CALL)] },
    { pbx_sees_all_calls: async () => ({ data: reviewer, error: null }) }
  );
  service = createFakeDb({
    calls: [call(CALL), call(HIDDEN)],
    call_recordings: [{ call_id: CALL, account_id: A, erased_at: null }],
    call_transcripts: transcript
      ? [{ call_id: CALL, account_id: A, ...transcript }]
      : [],
    call_access_log: [],
  });
  mocks.service = service.db;
}

const post = (id = CALL) =>
  POST(
    new Request(`https://crm.example.com/api/pbx/calls/${id}/transcript`, {
      method: 'POST',
    }),
    {
      params: Promise.resolve({ id }),
    }
  );

const DONE = {
  status: 'done',
  body: 'Hello, I need the statements.',
  language: 'en',
};

beforeEach(() => {
  vi.clearAllMocks();
  reviewer = false;
  setup(DONE);
  as('agent');
});

describe('POST /api/pbx/calls/[id]/transcript', () => {
  it('logs the read, then answers the text', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'done',
      text: DONE.body,
      language: 'en',
    });
    expect(service.tables.call_access_log).toEqual([
      expect.objectContaining({
        call_id: CALL,
        user_id: 'user-1',
        action: 'transcript',
      }),
    ]);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('loads no text before the access-log row exists', async () => {
    const res = await post();
    expect((await res.json()).text).toBe(DONE.body);
    const at = service.log.findIndex((l) => l.table === 'call_access_log');
    expect(at).toBeGreaterThan(-1);
    const names = (l: { cols?: string }) => (l.cols ?? '').split(/,\s*/);
    const transcriptReads = service.log
      .map((l, i) => ({ ...l, i }))
      .filter((l) => l.table === 'call_transcripts' && l.op === 'select');
    expect(
      transcriptReads.filter((l) => names(l).includes('body')).map((l) => l.i)
    ).toEqual([expect.any(Number)]);
    for (const l of transcriptReads.filter((l) => l.i < at))
      expect(names(l)).not.toContain('body');
    // The text is read once, after the log.
    expect(transcriptReads.filter((l) => l.i > at)).toHaveLength(1);
  });

  it('answers done-without-text as its state, never reading the body', async () => {
    setup({ status: 'done', body: '', language: 'en' });
    expect(await (await post()).json()).toEqual({ status: 'done' });
    expect(service.tables.call_access_log).toEqual([]);
    for (const l of service.log.filter((l) => l.table === 'call_transcripts'))
      expect((l.cols ?? '').split(/,\s*/)).not.toContain('body');
  });

  it('is 404 for a call the caller cannot see, with nothing logged', async () => {
    const res = await post(HIDDEN);
    expect(res.status).toBe(404);
    expect(service.tables.call_access_log).toEqual([]);
  });

  it('is 403 for a viewer, unless they review all calls', async () => {
    as('viewer');
    expect((await post()).status).toBe(403);
    expect(service.tables.call_access_log).toEqual([]);
    reviewer = true;
    setup(DONE);
    expect((await post()).status).toBe(200);
  });

  it('sends no text when the log refuses (not playable)', async () => {
    service.fail('call_access_log', 'insert', {
      code: '55000',
      message: 'This recording is not playable (held, erased or not fetched)',
    });
    const res = await post();
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toContain('statements');
  });

  it('says when there is nothing to read yet, logging nothing', async () => {
    setup(null);
    expect(await (await post()).json()).toEqual({ status: 'none' });
    setup({ status: 'working', body: null, language: null });
    expect(await (await post()).json()).toEqual({ status: 'working' });
    setup({ status: 'failed', body: null, language: null, error: 'model' });
    expect(await (await post()).json()).toEqual({ status: 'failed' });
    // A recording playback refuses rotates as 'failed'/'unplayable' in the
    // worker's queue; to the person it is a call with no transcript.
    setup({
      status: 'failed',
      body: null,
      language: null,
      error: 'unplayable',
    });
    expect(await (await post()).json()).toEqual({ status: 'none' });
    expect(service.tables.call_access_log).toEqual([]);
  });
});
