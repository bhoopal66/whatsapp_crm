import { beforeEach, describe, expect, it, vi } from 'vitest';

// The handlers load the case as the case routes do (the caller's role,
// the ACTIVE account) and write through the same store calls, as the
// caller. A stale stage refuses; bad or foreign arguments refuse before
// any read.

const m = vi.hoisted(() => ({
  load: vi.fn(),
  setStage: vi.fn(),
  addNote: vi.fn(),
  record: vi.fn(),
  history: vi.fn(),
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
  }),
  caseNotesStore: () => ({ add: m.addNote }),
  caseSlaStore: () => ({ timers: async () => [] }),
  caseToolsStore: () => ({
    checklist: async () => ({ items: [], missing: [] }),
  }),
}));
vi.mock('@/lib/brain/sink', () => ({
  brainSink: () => ({ record: m.record }),
  stageChangedEvent: (_ref: unknown, r: { moved: boolean }) =>
    r.moved ? { kind: 'stage' } : null,
}));

import { CaseHttpError } from '@/lib/cases/http';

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
    m.history.mockResolvedValue({ stages: [], reassignments: [], details: [] });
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

  it("returns the caller's newest move to that stage as historyId", async () => {
    const at = new Date('2026-11-29T00:00:00Z');
    const row = (id: string, actorId: string, toStage: string) => ({
      id,
      fromStage: 'Interested',
      toStage,
      outcome: null,
      actorId,
      actorRole: 'agent',
      changedAt: at,
    });
    m.history.mockResolvedValue({
      stages: [
        row('40', 'user-1', 'Submitted'),
        row('41', 'user-1', 'Submitted'),
        row('42', 'someone-else', 'Submitted'),
        row('43', 'user-1', 'Approved'),
      ],
      reassignments: [],
      details: [],
    });
    const { h } = handlers();
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Interested', to: 'Submitted' },
        CTX
      )
    ).resolves.toEqual({ moved: true, stage: 'Submitted', historyId: '41' });

    // The move happened: a failed read is no id, never a refusal.
    m.history.mockRejectedValue(new Error('down'));
    await expect(
      h.case_move_stage(
        { caseId: CASE, from: 'Interested', to: 'Submitted' },
        CTX
      )
    ).resolves.toEqual({ moved: true, stage: 'Submitted', historyId: null });

    // Nothing moved: nothing to read.
    m.history.mockClear();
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
    expect(m.history).not.toHaveBeenCalled();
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
});
