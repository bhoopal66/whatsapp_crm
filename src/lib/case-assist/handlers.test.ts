import { beforeEach, describe, expect, it, vi } from 'vitest';

// The handlers load the case as the case routes do (the caller's role,
// the ACTIVE account) and write through the same store calls, as the
// caller. A stale stage refuses; bad or foreign arguments refuse before
// any read.

const m = vi.hoisted(() => ({
  load: vi.fn(),
  setStage: vi.fn(),
  addNote: vi.fn(),
  createTask: vi.fn(),
  assemble: vi.fn(),
  storage: { from: () => null },
  liveWithdrawal: vi.fn(),
  record: vi.fn(),
  history: vi.fn(),
  lastMove: vi.fn(),
}));

vi.mock('@/lib/cases/http', () => {
  class CaseHttpError extends Error {
    constructor(
      readonly status: number,
      msg: string
    ) {
      super(msg);
    }
  }
  return { CaseHttpError, loadCaseForCaller: m.load };
});
vi.mock('@/lib/cases/server', () => ({
  caseStore: () => ({
    setStage: m.setStage,
    stagesFor: async () => ['Interested', 'Submitted', 'Approved'],
    history: m.history,
    lastStageMoveId: m.lastMove,
  }),
  caseNotesStore: () => ({ add: m.addNote }),
  caseSlaStore: () => ({ timers: async () => [] }),
  caseToolsStore: () => ({
    checklist: async () => ({ items: [], missing: [] }),
    createTitledTask: m.createTask,
    hasLiveWithdrawal: m.liveWithdrawal,
  }),
}));
vi.mock('@/lib/case-files/assembly', () => ({ assembleCaseFile: m.assemble }));
vi.mock('@/lib/submission-groups/server', () => ({
  supabaseAdmin: () => ({ storage: m.storage }),
}));
vi.mock('@/lib/brain/sink', () => ({
  brainSink: () => ({ record: m.record }),
  stageChangedEvent: (_ref: unknown, r: { moved: boolean }) =>
    r.moved ? { kind: 'stage' } : null,
}));

import {
  CaseFilesRefusedError,
  CaseFilesStoreError,
} from '@/lib/case-files/store';
import { CaseHttpError } from '@/lib/cases/http';
import { CaseStoreError } from '@/lib/cases/store';

import { caseAssistHandlers } from './handlers';

/** The router passes the context; these handlers do not read it. */
const CTX = {} as never;

const CASE = '33333333-3333-4333-8333-333333333333';
const OTHER = '55555555-5555-4555-8555-555555555555';
const kase = {
  id: CASE,
  accountId: 'acct',
  groupId: 'g',
  isLead: false,
  stage: 'Interested',
  bankName: 'ADCB',
  bankCode: 'ADCB',
  product: 'Business account',
  priority: 'normal',
  dueAt: null,
  openedAt: new Date('2026-11-01T00:00:00Z'),
  closedAt: null,
  contactId: null,
};

function handlers() {
  const deferred: Array<() => Promise<void>> = [];
  const h = caseAssistHandlers({
    accountId: 'acct',
    userId: 'user-1',
    caseId: CASE,
    defer: (fn) => deferred.push(fn),
    now: () => new Date('2026-11-29T00:00:00Z'),
  });
  return { h, deferred };
}

describe('case assist handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.load.mockResolvedValue({ case: kase, role: 'agent' });
    m.setStage.mockResolvedValue({
      moved: true,
      fromStage: 'Interested',
      toStage: 'Submitted',
    });
    m.addNote.mockResolvedValue({ noteId: 'n1' });
    m.createTask.mockResolvedValue('t1');
    m.liveWithdrawal.mockResolvedValue(false);
    m.history.mockResolvedValue({ stages: [], reassignments: [], details: [] });
    m.lastMove.mockResolvedValue(null);
  });

  it('reads the facts as the caller, for the case of the request only', async () => {
    const { h } = handlers();
    const facts = await h.case_read({ caseId: CASE }, CTX);
    expect(m.load).toHaveBeenCalledWith(
      { accountId: 'acct', userId: 'user-1' },
      CASE,
      expect.anything()
    );
    expect(facts).toMatchObject({ stage: 'Interested', daysInStage: 28 });
    await expect(h.case_read({ caseId: OTHER }, CTX)).rejects.toThrow(
      'bad_args'
    );
  });

  it('moves the stage as the caller, a case writer, from the stage seen', async () => {
    const { h, deferred } = handlers();
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Interested', to: 'Submitted' },
        CTX
      )
    ).resolves.toEqual({ moved: true, stage: 'Submitted', historyId: null });
    expect(m.load.mock.calls[0]?.[3]).toEqual({ write: true });
    expect(m.setStage).toHaveBeenCalledWith(CASE, 'user-1', 'Submitted', null);
    expect(deferred).toHaveLength(1);
  });

  it("returns the caller's newest move to that stage as historyId, from one row", async () => {
    m.lastMove.mockResolvedValue('41');
    const { h } = handlers();
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Interested', to: 'Submitted' },
        CTX
      )
    ).resolves.toEqual({ moved: true, stage: 'Submitted', historyId: '41' });
    expect(m.lastMove).toHaveBeenCalledWith(CASE, 'user-1', 'Submitted');
    // Not the whole history (three tables) for one id.
    expect(m.history).not.toHaveBeenCalled();

    // The move happened: a failed read is no id, never a refusal.
    m.lastMove.mockRejectedValue(new Error('down'));
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Interested', to: 'Submitted' },
        CTX
      )
    ).resolves.toEqual({ moved: true, stage: 'Submitted', historyId: null });

    // Nothing moved: nothing to read.
    m.lastMove.mockClear();
    m.setStage.mockResolvedValue({
      moved: false,
      fromStage: 'Interested',
      toStage: 'Interested',
    });
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Interested', to: 'Submitted' },
        CTX
      )
    ).resolves.toEqual({ moved: false, stage: 'Submitted', historyId: null });
    expect(m.lastMove).not.toHaveBeenCalled();
  });

  it.each([
    ['an 85-character stage', 'S'.repeat(85), 'S'.repeat(80)],
    ['a stage with < and >', 'Docs <hold> ok', 'Docs hold ok'],
  ])(
    'moves a case whose stage is %s, seen as its facts text',
    async (_n, raw, seen) => {
      m.load.mockResolvedValue({
        case: { ...kase, stage: raw },
        role: 'agent',
      });
      const { h } = handlers();
      await expect(
        h.case_move_stage({ caseId: CASE, from: seen, to: 'Submitted' }, CTX)
      ).resolves.toEqual({ moved: true, stage: 'Submitted', historyId: null });
    }
  );

  it('refuses a stale stage, a final stage and a role without write', async () => {
    const { h } = handlers();
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Submitted', to: 'Interested' },
        CTX
      )
    ).rejects.toThrow('changed');
    await expect(
      h.case_move_stage({ caseId: CASE, from: 'Interested', to: 'Funded' }, CTX)
    ).rejects.toThrow('bad_args');
    m.load.mockRejectedValueOnce(new CaseHttpError(403, 'Not allowed'));
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Interested', to: 'Submitted' },
        CTX
      )
    ).rejects.toThrow('refused');
    m.load.mockRejectedValueOnce(new CaseHttpError(404, 'Case not found'));
    await expect(
      h.case_add_note({ caseId: CASE, body: 'x' }, CTX)
    ).rejects.toThrow('not_found');
    expect(m.setStage).not.toHaveBeenCalled();
    expect(m.addNote).not.toHaveBeenCalled();
  });

  it('moves an open case to Approved, never a closed one at Approved', async () => {
    const { h } = handlers();
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Interested', to: 'Approved' },
        CTX
      )
    ).resolves.toEqual({ moved: true, stage: 'Approved', historyId: null });
    // A legacy approval: closed at Approved, an open stage since 423.
    m.load.mockResolvedValue({
      case: { ...kase, stage: 'Approved', closedAt: new Date('2026-12-01') },
      role: 'agent',
    });
    m.setStage.mockClear();
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Approved', to: 'Submitted' },
        CTX
      )
    ).rejects.toThrow('refused');
    expect(m.setStage).not.toHaveBeenCalled();
  });

  it('adds the note as the caller and records it for the second brain later', async () => {
    const { h, deferred } = handlers();
    await expect(
      h.case_add_note({ caseId: CASE, body: 'Passport copy due' }, CTX)
    ).resolves.toEqual({ noteId: 'n1' });
    expect(m.addNote).toHaveBeenCalledWith(CASE, 'user-1', 'Passport copy due');
    expect(m.record).not.toHaveBeenCalled();
    await deferred[0]!();
    expect(m.record).toHaveBeenCalledTimes(1);
  });

  it('creates an internal task as the caller, a case writer, and returns its id', async () => {
    const { h, deferred } = handlers();
    await expect(
      h.case_task_create(
        {
          caseId: CASE,
          title: 'Collect Passport copy',
          dueAt: '2026-12-14T12:00:00.000Z',
        },
        CTX
      )
    ).resolves.toEqual({ taskId: 't1' });
    expect(m.load).toHaveBeenCalledWith(
      { accountId: 'acct', userId: 'user-1' },
      CASE,
      expect.anything(),
      { write: true }
    );
    expect(m.createTask).toHaveBeenCalledWith({
      caseId: CASE,
      actor: 'user-1',
      title: 'Collect Passport copy',
      dueAt: new Date('2026-12-14T12:00:00.000Z'),
    });
    await h.case_task_create({ caseId: CASE, title: 'Call the bank' }, CTX);
    expect(m.createTask).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Call the bank', dueAt: null })
    );
    // Nothing is deferred: no note, no message.
    expect(deferred).toEqual([]);
  });

  it('refuses a task on a closed case, for another case, or for a reader', async () => {
    const { h } = handlers();
    await expect(
      h.case_task_create({ caseId: OTHER, title: 'x' }, CTX)
    ).rejects.toThrow('bad_args');
    m.load.mockResolvedValueOnce({
      case: { ...kase, closedAt: new Date('2026-12-01') },
      role: 'agent',
    });
    await expect(
      h.case_task_create({ caseId: CASE, title: 'x' }, CTX)
    ).rejects.toThrow('refused');
    m.load.mockRejectedValueOnce(new CaseHttpError(403, 'Not allowed'));
    await expect(
      h.case_task_create({ caseId: CASE, title: 'x' }, CTX)
    ).rejects.toThrow('refused');
    expect(m.createTask).not.toHaveBeenCalled();
  });

  it('refuses a task on a case with a live withdrawal request, and when that cannot be read', async () => {
    const { h } = handlers();
    m.liveWithdrawal.mockResolvedValueOnce(true);
    await expect(
      h.case_task_create({ caseId: CASE, title: 'x' }, CTX)
    ).rejects.toThrow('refused');
    expect(m.liveWithdrawal).toHaveBeenCalledWith(CASE, 'acct');
    m.liveWithdrawal.mockRejectedValueOnce(new Error('read failed'));
    await expect(
      h.case_task_create({ caseId: CASE, title: 'x' }, CTX)
    ).rejects.toThrow();
    expect(m.createTask).not.toHaveBeenCalled();
  });
});

describe('case_file_build', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.load.mockResolvedValue({ case: kase, role: 'coordinator' });
    m.liveWithdrawal.mockResolvedValue(false);
  });

  it("builds as the caller through 182's assembly, after the build route's load", async () => {
    const { h, deferred } = handlers();
    m.assemble.mockResolvedValueOnce({
      buildId: 'b1',
      version: 3,
      objectPath: 'cases/x/bundle-y.pdf',
      merged: true,
    });
    await expect(h.case_file_build({ caseId: CASE }, CTX)).resolves.toEqual({
      buildId: 'b1',
      version: 3,
    });
    // As POST /api/cases/[id]/build: no write flag; 182 decides who builds.
    expect(m.load).toHaveBeenCalledWith(
      { accountId: 'acct', userId: 'user-1' },
      CASE,
      expect.anything()
    );
    expect(m.assemble).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'user-1',
        caseId: CASE,
        deps: { storage: m.storage },
      })
    );
    // Nothing is deferred: nothing is sent.
    expect(deferred).toEqual([]);
  });

  it('refuses another case, and a case with a live withdrawal request, before building', async () => {
    const { h } = handlers();
    await expect(h.case_file_build({ caseId: OTHER }, CTX)).rejects.toThrow(
      'bad_args'
    );
    await expect(
      h.case_file_build({ caseId: CASE, merged: true }, CTX)
    ).rejects.toThrow('bad_args');
    m.liveWithdrawal.mockResolvedValueOnce(true);
    await expect(h.case_file_build({ caseId: CASE }, CTX)).rejects.toThrow(
      'refused'
    );
    expect(m.liveWithdrawal).toHaveBeenCalledWith(CASE, 'acct');
    m.load.mockRejectedValueOnce(new CaseHttpError(404, 'Case not found'));
    await expect(h.case_file_build({ caseId: CASE }, CTX)).rejects.toThrow(
      'not_found'
    );
    expect(m.assemble).not.toHaveBeenCalled();
  });

  it("reports 182's refusals as its own codes", async () => {
    const { h } = handlers();
    for (const [reason, code] of [
      ['NOT_ALLOWED', 'not_allowed'],
      ['FILE_NOT_READY', 'file_not_ready'],
      ['CASE_CLOSED', 'case_closed'],
      ['READY_CHECK_FAILED', 'ready_check_failed'],
      ['BUILD_INVALID', 'build_invalid'],
      ['BUILD_STALE', 'build_stale'],
      ['BUILD_TOO_LARGE', 'build_too_large'],
      ['FORM_NOT_FLATTENED', 'form_not_flattened'],
      ['FILE_INTEGRITY', 'file_integrity'],
      ['CASE_NOT_FOUND', 'not_found'],
      ['STORAGE_UNAVAILABLE', 'failed'],
      ['SPEC_INVALID', 'refused'],
    ] as const) {
      m.assemble.mockRejectedValueOnce(new CaseFilesRefusedError(reason));
      await expect(
        h.case_file_build({ caseId: CASE }, CTX),
        reason
      ).rejects.toThrow(new RegExp(`^${code}$`));
    }
    m.assemble.mockRejectedValueOnce(new Error('storage down'));
    await expect(h.case_file_build({ caseId: CASE }, CTX)).rejects.toThrow(
      /^failed$/
    );
  });

  it('logs a store failure by function and SQLSTATE, as the case routes do', async () => {
    const { h } = handlers();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    m.assemble.mockRejectedValueOnce(
      new CaseFilesStoreError('case_file_build_reserve', '57014')
    );
    await expect(h.case_file_build({ caseId: CASE }, CTX)).rejects.toThrow(
      /^failed$/
    );
    m.liveWithdrawal.mockRejectedValueOnce(
      new CaseStoreError('case_withdrawal_requests', '57014')
    );
    await expect(h.case_file_build({ caseId: CASE }, CTX)).rejects.toThrow(
      /^failed$/
    );
    expect(err.mock.calls).toEqual([
      ['[case-assist] store failure:', 'case_file_build_reserve', '57014'],
      ['[case-assist] store failure:', 'case_withdrawal_requests', '57014'],
    ]);
    err.mockRestore();
  });
});
