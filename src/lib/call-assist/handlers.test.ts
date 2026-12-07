// The call Assistant's handlers: reading a call is logged like opening
// its transcript, and refused the same way; a task goes on the call's
// customer as the person's own follow-up, through their client.
import { beforeEach, describe, expect, it } from 'vitest';

import { createFakeDb, type FakeDb } from '@/lib/pbx/__tests__/fake-db';

import type { AssistContext } from '@/lib/assist/guard';

import { CallAssistActionError, callAssistHandlers } from './handlers';

const CTX = {} as AssistContext;

const A = '00000000-0000-4000-8000-00000000000a';
const CALL = '00000000-0000-4000-8000-000000000001';
const HIDDEN = '00000000-0000-4000-8000-000000000002';
const CONTACT = '00000000-0000-4000-8000-0000000000c1';
const USER = '00000000-0000-4000-8000-0000000000a1';
const call = (id: string) => ({
  id,
  account_id: A,
  recording_state: 'fetched',
  started_at: '2026-11-29T21:30:00.000Z',
  created_at: '2026-11-29T21:30:00.000Z',
  contact_id: CONTACT,
  remote_number: '971501234567',
  direction: 'outbound',
  talk_seconds: 120,
});

let rls: FakeDb;
let service: FakeDb;
const handlers = (callId = CALL) =>
  callAssistHandlers({
    rls: rls.db,
    service: service.db,
    accountId: A,
    userId: USER,
    callId,
  });

beforeEach(() => {
  rls = createFakeDb({ calls: [call(CALL)], tasks: [] });
  service = createFakeDb({
    calls: [call(CALL), call(HIDDEN)],
    call_recordings: [{ call_id: CALL, account_id: A, erased_at: null }],
    call_transcripts: [
      { call_id: CALL, account_id: A, status: 'done', body: 'Hello there' },
    ],
    call_access_log: [],
  });
});

const code = async (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e) => (e instanceof CallAssistActionError ? e.message : String(e))
  );

describe('call_read', () => {
  it('logs a transcript read, then returns facts without identity', async () => {
    const out = await handlers().call_read({ callId: CALL }, CTX);
    expect(out).toEqual({
      facts: { direction: 'outbound', day: '2026-11-30', talkSeconds: 120 },
      transcript: 'Hello there',
    });
    expect(service.tables.call_access_log).toEqual([
      expect.objectContaining({
        call_id: CALL,
        user_id: USER,
        action: 'transcript',
      }),
    ]);
  });

  it('refuses a hidden call, a held recording, a missing transcript or another call', async () => {
    expect(
      await code(handlers(HIDDEN).call_read({ callId: HIDDEN }, CTX))
    ).toBe('not_found');
    expect(await code(handlers().call_read({ callId: HIDDEN }, CTX))).toBe(
      'bad_args'
    );
    service.fail('call_access_log', 'insert', {
      code: '55000',
      message: 'not playable',
    });
    expect(await code(handlers().call_read({ callId: CALL }, CTX))).toBe(
      'refused'
    );
    beforeEachAgain();
    service.tables.call_transcripts = [];
    expect(await code(handlers().call_read({ callId: CALL }, CTX))).toBe(
      'no_transcript'
    );
  });

  it('logs no transcript read when there is no text to show', async () => {
    for (const rows of [
      [],
      [{ call_id: CALL, account_id: A, status: 'working', body: null }],
      [{ call_id: CALL, account_id: A, status: 'failed', body: null }],
    ]) {
      beforeEachAgain();
      service.tables.call_transcripts = rows;
      expect(await code(handlers().call_read({ callId: CALL }, CTX))).toBe(
        'no_transcript'
      );
      expect(service.tables.call_access_log).toEqual([]);
    }
  });

  it('logs exactly one read, before the text it answers with is read', async () => {
    await handlers().call_read({ callId: CALL }, CTX);
    expect(service.tables.call_access_log).toHaveLength(1);
    const steps = service.log
      .filter((l) => /^call_(transcripts|access_log)$/.test(l.table))
      .map((l) => `${l.table}:${l.op}`);
    // Before the log: the state, then whether there is text (no text read).
    expect(steps).toEqual([
      'call_transcripts:select',
      'call_transcripts:select',
      'call_access_log:insert',
      'call_transcripts:select',
    ]);
  });

  it('loads no text before the access-log row exists', async () => {
    await handlers().call_read({ callId: CALL }, CTX);
    const at = service.log.findIndex((l) => l.table === 'call_access_log');
    expect(at).toBeGreaterThan(-1);
    const reads = service.log
      .map((l, i) => ({ ...l, i }))
      .filter((l) => l.table === 'call_transcripts');
    const hasBody = (l: { cols?: string }) =>
      (l.cols ?? '').split(/,\s*/).includes('body');
    for (const l of reads.filter((l) => l.i < at))
      expect(hasBody(l)).toBe(false);
    expect(reads.filter((l) => l.i > at).some(hasBody)).toBe(true);
  });

  it('reads no text for a done transcript with an empty body, and logs nothing', async () => {
    service.tables.call_transcripts = [
      { call_id: CALL, account_id: A, status: 'done', body: '' },
    ];
    expect(await code(handlers().call_read({ callId: CALL }, CTX))).toBe(
      'no_transcript'
    );
    expect(service.tables.call_access_log).toEqual([]);
    for (const l of service.log.filter((l) => l.table === 'call_transcripts'))
      expect((l.cols ?? '').split(/,\s*/)).not.toContain('body');
  });
});

function beforeEachAgain() {
  service = createFakeDb({
    calls: [call(CALL)],
    call_recordings: [{ call_id: CALL, account_id: A, erased_at: null }],
    call_transcripts: [],
    call_access_log: [],
  });
}

describe('call_create_task', () => {
  it("files the person's own follow-up on the call's customer", async () => {
    const out = (await handlers().call_create_task(
      {
        callId: CALL,
        title: 'Confirm with ADCB',
        dueAt: '2026-11-30T06:00:00.000Z',
      },
      CTX
    )) as { taskId: string };
    expect(out.taskId).toBeTruthy();
    expect(rls.tables.tasks[0]).toMatchObject({
      title: 'Confirm with ADCB',
      kind: 'follow_up',
      source: 'manual',
      contact_id: CONTACT,
      assigned_to: USER,
      created_by: USER,
      account_id: A,
      due_at: '2026-11-30T06:00:00.000Z',
    });
  });

  it('refuses bad arguments and a call the person cannot see', async () => {
    expect(
      await code(
        handlers().call_create_task(
          { callId: CALL, title: '', dueAt: null },
          CTX
        )
      )
    ).toBe('bad_args');
    expect(
      await code(
        handlers(HIDDEN).call_create_task(
          {
            callId: HIDDEN,
            title: 'x',
            dueAt: null,
          },
          CTX
        )
      )
    ).toBe('not_found');
    expect(rls.tables.tasks).toEqual([]);
  });
});
