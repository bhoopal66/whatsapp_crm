import type { CaseRecord } from './case-page';
import type { CaseDetail } from './case-page';
import { describe, expect, it } from 'vitest';

import {
  caseTabDisabled,
  caseLocks,
  docStatusLocked,
  reasonErrorKey,
  allowedNextStages,
  outcomeReasonCodes,
  canTakeOver,
  docRequestKey,
  detailsErrorKey,
  detailsPatch,
  fromLocalInput,
  groupEndView,
  isFinalStage,
  isSnoozed,
  requestedRecently,
  snoozeErrorKey,
  SNOOZE_REASON_MAX,
  unsnoozeAlreadyDone,
  normaliseAmount,
  OUTCOME_REASON_CODES,
  parseCaseDetail,
  reasonOwed,
  resolveCaseTab,
  runningTimers,
  slaChipTone,
  caseAwayStep,
  CASE_RETURN_RELOAD_MS,
  stageChangedTo,
  stageErrorKey,
  stageMoveBody,
  takeoverNotApproved,
  toLocalInput,
  visibleCaseTabs,
} from './case-page';
import { OUTCOME_REASON_CODES as SERVER_REASON_CODES } from './dashboard';

const detail = {
  case: {
    id: 'c1',
    accountId: 'a1',
    groupId: 'g1',
    submissionRef: 'SUB-1',
    submissionStatus: 'UNDER_REVIEW',
    contactId: 'k1',
    contactName: 'Aisha',
    contactOwnName: 'Aisha K',
    bankCode: 'ADCB',
    bankName: 'ADCB',
    product: 'Personal loan',
    amount: '150000.00',
    agentId: 'u1',
    coordinatorId: null,
    stage: 'Submitted',
    priority: 'high',
    dueAt: '2026-10-20T10:00:00.000Z',
    slaState: 'due_soon',
    openedAt: '2026-10-01T08:00:00.000Z',
    closedAt: null,
    outcome: null,
    groupEndedAt: null,
    externalUrl: 'https://compass.example/cases/9',
    externalChangedAt: '2026-10-20T09:00:00.000Z',
  },
  role: 'coordinator',
  permissions: { canWrite: true, canReassign: false, canSeeAudit: false },
  stages: ['Submitted', 'Approved', 'Declined', 'Withdrawn', 'Closed'],
  history: {
    stages: [
      {
        fromStage: null,
        toStage: 'Submitted',
        outcome: null,
        actorId: null,
        actorRole: 'api',
        changedAt: '2026-10-01T08:00:00.000Z',
      },
      { bogus: true },
    ],
    reassignments: [
      {
        field: 'agent',
        fromUser: 'u0',
        toUser: 'u1',
        actorId: 'u9',
        changedAt: '2026-10-02T08:00:00.000Z',
      },
      { field: 'owner', toUser: 'x' },
    ],
    details: [
      {
        field: 'amount',
        fromValue: '1',
        toValue: '2',
        actorId: 'u1',
        changedAt: '2026-10-03T08:00:00.000Z',
      },
    ],
  },
  timers: [
    {
      timer: 'bank_response',
      stage: 'Submitted',
      startedAt: '2026-10-01T08:00:00.000Z',
      dueSoonAt: '2026-10-02T08:00:00.000Z',
      dueAt: '2026-10-03T08:00:00.000Z',
      stoppedAt: null,
      state: 'due_soon',
    },
    {
      timer: 'customer_reply',
      stage: 'Submitted',
      startedAt: '2026-10-01T08:00:00.000Z',
      dueSoonAt: null,
      dueAt: null,
      stoppedAt: '2026-10-01T09:00:00.000Z',
      state: 'weird',
    },
  ],
  outcomeReason: null,
};

describe('parseCaseDetail', () => {
  it('reads canSendToGroup (352) apart from canWrite', () => {
    const d = parseCaseDetail({
      ...detail,
      permissions: { canWrite: false, canSendToGroup: true },
    });
    expect(d!.permissions).toMatchObject({
      canWrite: false,
      canSendToGroup: true,
    });
  });

  it('reads a full detail and drops malformed rows', () => {
    const d = parseCaseDetail(detail);
    expect(d).not.toBeNull();
    expect(d!.case.priority).toBe('high');
    expect(d!.case.amount).toBe('150000.00');
    expect(d!.case.submissionStatus).toBe('UNDER_REVIEW');
    expect(d!.case.contactOwnName).toBe('Aisha K');
    expect(d!.role).toBe('coordinator');
    expect(d!.permissions).toEqual({
      canWrite: true,
      canReassign: false,
      canSeeAudit: false,
      canSendToGroup: false,
    });
    expect(d!.history.stages).toHaveLength(1);
    expect(d!.history.reassignments).toHaveLength(1);
    expect(d!.history.details).toHaveLength(1);
    expect(d!.timers[1].state).toBeNull();
    expect(runningTimers(d!.timers).map((t) => t.timer)).toEqual([
      'bank_response',
    ]);
  });

  it('refuses a body that is not a case', () => {
    expect(parseCaseDetail(null)).toBeNull();
    expect(parseCaseDetail({ case: {} })).toBeNull();
    expect(parseCaseDetail({ ...detail, role: 'owner' })).toBeNull();
    expect(
      parseCaseDetail({ ...detail, case: { ...detail.case, stage: null } })
    ).toBeNull();
  });

  it('defaults what is missing rather than failing', () => {
    const d = parseCaseDetail({
      case: { ...detail.case, priority: 'whatever' },
      role: 'agent',
    });
    expect(d!.case.priority).toBe('normal');
    expect(d!.permissions.canWrite).toBe(false);
    expect(d!.stages).toEqual([]);
    expect(d!.history).toEqual({ stages: [], reassignments: [], details: [] });
    expect(d!.timers).toEqual([]);
    expect(d!.outcomeReason).toBeNull();
  });

  it('reads the outcome reason', () => {
    const d = parseCaseDetail({
      ...detail,
      outcomeReason: {
        reasonCode: 'KYC_AML',
        reasonText: null,
        createdAt: '2026-10-04T00:00:00.000Z',
      },
    });
    expect(d!.outcomeReason?.reasonCode).toBe('KYC_AML');
  });

  it('reads the Compass link, sync time and lock (134)', () => {
    const d = parseCaseDetail({
      ...detail,
      managedExternally: true,
      locked: true,
    });
    expect(d!.case.externalUrl).toBe('https://compass.example/cases/9');
    expect(d!.case.externalChangedAt).toBe('2026-10-20T09:00:00.000Z');
    expect(d!.managedExternally).toBe(true);
    expect(d!.locked).toBe(true);
    const bare = parseCaseDetail({
      ...detail,
      case: {
        ...detail.case,
        externalUrl: { href: 1 },
        externalChangedAt: undefined,
      },
      locked: 'yes',
    });
    expect(bare!.case.externalUrl).toBeNull();
    expect(bare!.case.externalChangedAt).toBeNull();
    expect(bare!.managedExternally).toBe(false);
    expect(bare!.locked).toBe(false);
  });

  it('reads the snooze end (185), null when missing or not a time', () => {
    expect(
      parseCaseDetail({ ...detail, snoozedUntil: '2026-11-12T05:00:00.000Z' })!
        .snoozedUntil
    ).toBe('2026-11-12T05:00:00.000Z');
    expect(parseCaseDetail(detail)!.snoozedUntil).toBeNull();
    expect(
      parseCaseDetail({ ...detail, snoozedUntil: 'soon' })!.snoozedUntil
    ).toBeNull();
    expect(
      parseCaseDetail({ ...detail, snoozedUntil: 1 })!.snoozedUntil
    ).toBeNull();
  });
});

describe('snooze (185)', () => {
  const now = new Date('2026-11-10T10:00:00.000Z');
  it('is snoozed only while the end is ahead', () => {
    expect(isSnoozed('2026-11-10T10:00:01.000Z', now)).toBe(true);
    expect(isSnoozed('2026-11-10T10:00:00.000Z', now)).toBe(false);
    expect(isSnoozed('2026-11-09T10:00:00.000Z', now)).toBe(false);
    expect(isSnoozed(null, now)).toBe(false);
    expect(isSnoozed('nope', now)).toBe(false);
  });
  it('maps the snooze refusals', () => {
    expect(snoozeErrorKey(403, 'NOT_ALLOWED')).toBe('notAllowed');
    expect(snoozeErrorKey(403, undefined)).toBe('notAllowed');
    expect(snoozeErrorKey(409, 'CASE_CLOSED')).toBe('caseClosed');
    expect(snoozeErrorKey(422, 'SNOOZE_INVALID')).toBe('invalid');
    expect(snoozeErrorKey(500, null)).toBe('unknown');
  });
  it("treats unsnooze's 422 as already not snoozed", () => {
    expect(unsnoozeAlreadyDone(422)).toBe(true);
    expect(unsnoozeAlreadyDone(403)).toBe(false);
    expect(SNOOZE_REASON_MAX).toBe(200);
  });
});

describe('the Compass lock (134)', () => {
  it('locks stage, details and outcome reason only when locked', () => {
    expect(caseLocks({ locked: true })).toEqual({
      stage: true,
      details: true,
      outcomeReason: true,
    });
    expect(caseLocks({ locked: false })).toEqual({
      stage: false,
      details: false,
      outcomeReason: false,
    });
  });

  it('locks document received and rejected, never requested', () => {
    expect(docStatusLocked('received', true)).toBe(true);
    expect(docStatusLocked('rejected', true)).toBe(true);
    expect(docStatusLocked('requested', true)).toBe(false);
    expect(docStatusLocked('received', false)).toBe(false);
  });

  it('names MANAGED_EXTERNALLY in the stage, details and reason errors', () => {
    expect(stageErrorKey(409, 'MANAGED_EXTERNALLY')).toBe('managedExternally');
    expect(detailsErrorKey(409, 'MANAGED_EXTERNALLY')).toBe(
      'managedExternally'
    );
    expect(reasonErrorKey(409, 'MANAGED_EXTERNALLY')).toBe('managedExternally');
  });
});

describe('stage moves', () => {
  it('sends the outcome for Funded, Unfunded, Declined and Withdrawn only (423)', () => {
    expect(stageMoveBody('Funded')).toEqual({
      stage: 'Funded',
      outcome: 'Approved',
    });
    expect(stageMoveBody('Unfunded')).toEqual({
      stage: 'Unfunded',
      outcome: 'Unfunded',
    });
    expect(stageMoveBody('Approved')).toEqual({ stage: 'Approved' });
    expect(stageMoveBody('Declined')).toEqual({
      stage: 'Declined',
      outcome: 'Declined',
    });
    expect(stageMoveBody('Withdrawn')).toEqual({
      stage: 'Withdrawn',
      outcome: 'Withdrawn',
    });
    expect(stageMoveBody('Closed')).toEqual({ stage: 'Closed' });
    expect(stageMoveBody('Submitted')).toEqual({ stage: 'Submitted' });
  });

  it('sends the stage the person saw', () => {
    expect(stageMoveBody('Funded', 'Approved')).toEqual({
      stage: 'Funded',
      outcome: 'Approved',
      from: 'Approved',
    });
    expect(stageMoveBody('Docs', 'New')).toEqual({
      stage: 'Docs',
      from: 'New',
    });
  });

  it('recognises a move refused because the stage changed', () => {
    expect(stageErrorKey(409, 'STAGE_CHANGED')).toBe('stageChanged');
    const body = { code: 'STAGE_CHANGED', stage: 'Docs' };
    expect(stageChangedTo(409, body)).toBe('Docs');
    expect(stageChangedTo(409, { code: 'MANAGED_EXTERNALLY' })).toBeNull();
    expect(stageChangedTo(200, body)).toBeNull();
    expect(stageChangedTo(0, null)).toBeNull();
  });

  it('knows the final stages', () => {
    expect(isFinalStage('Closed')).toBe(true);
    expect(isFinalStage('Funded')).toBe(true);
    expect(isFinalStage('Unfunded')).toBe(true);
    expect(isFinalStage('Approved')).toBe(false);
    expect(isFinalStage('Submitted')).toBe(false);
  });

  it('keeps the reason codes equal to the server list', () => {
    expect([...OUTCOME_REASON_CODES]).toEqual([...SERVER_REASON_CODES]);
  });
});

describe('groupEndView', () => {
  it('names what happened to the WhatsApp group', () => {
    expect(groupEndView(null)).toBeNull();
    expect(
      groupEndView({ groupEnded: false, reason: 'NO_GROUP', end: null })
    ).toBeNull();
    const end = (o: object) => ({
      ended: true,
      reason: null,
      closed: true,
      closeError: null,
      closeDeferred: false,
      ...o,
    });
    expect(
      groupEndView({ groupEnded: true, reason: 'ENDED', end: end({}) })
    ).toBe('ended');
    expect(
      groupEndView({
        groupEnded: true,
        reason: 'ENDED',
        end: end({ closed: false, closeDeferred: true }),
      })
    ).toBe('pending');
    expect(
      groupEndView({
        groupEnded: true,
        reason: 'ENDED',
        end: end({ closed: false, closeError: 'boom' }),
      })
    ).toBe('failed');
    expect(
      groupEndView({ groupEnded: false, reason: 'ALREADY_ENDED', end: null })
    ).toBe('ended');
    expect(
      groupEndView({ groupEnded: false, reason: 'END_FAILED', end: null })
    ).toBe('failed');
    expect(
      groupEndView({ groupEnded: false, reason: 'NO_DEPS', end: null })
    ).toBe('pending');
  });
});

describe('result codes', () => {
  it('maps document request results', () => {
    expect(docRequestKey(409, 'NOTHING_MISSING')).toBe('nothingMissing');
    expect(docRequestKey(409, 'BLOCKED')).toBe('blocked');
    expect(docRequestKey(409, 'REFUSED')).toBe('refused');
    expect(docRequestKey(409, 'SEND_FAILED')).toBe('sendFailed');
    expect(docRequestKey(502, 'UNCONFIRMED')).toBe('unconfirmed');
    // The browser's own error, and a proxy's page: it may have gone out.
    for (const status of [0, 408, 500, 502, 524])
      expect(docRequestKey(status, undefined)).toBe('unconfirmed');
    expect(docRequestKey(429, 'SEND_RATE_LIMITED')).toBe('rateLimited');
    expect(docRequestKey(429, undefined)).toBe('rateLimited');
    expect(docRequestKey(400, undefined)).toBe('sendFailed');
  });

  it('reads who requested the documents a moment ago, and when (297)', () => {
    const body = { code: 'REQUESTED_RECENTLY', by: 'u-2', at: '2026-11-24' };
    expect(requestedRecently(409, body)).toEqual({
      by: 'u-2',
      at: '2026-11-24',
    });
    expect(requestedRecently(200, body)).toBeNull();
    expect(requestedRecently(409, { ...body, code: 'REFUSED' })).toBeNull();
    expect(requestedRecently(409, { ...body, at: null })).toBeNull();
    expect(requestedRecently(409, null)).toBeNull();
  });

  it('maps stage and detail refusals', () => {
    expect(detailsErrorKey(422, 'STAGE_NOT_IN_LIST')).toBe('stageNotInList');
    expect(detailsErrorKey(422, 'BANK_UNKNOWN')).toBe('bankUnknown');
    expect(detailsErrorKey(422, 'LEAD_INVALID')).toBe('leadBankTaken');
    expect(stageErrorKey(422, 'CASE_CLOSED')).toBe('caseClosed');
    expect(stageErrorKey(422, 'OUTCOME_STAGE_MISMATCH')).toBe('outcomeInvalid');
    expect(stageErrorKey(403, undefined)).toBe('notAllowed');
    expect(stageErrorKey(500, 'NOPE')).toBe('unknown');
  });

  it('recognises the not-yet-approved take-over', () => {
    expect(takeoverNotApproved(409, 'TEMPLATE_NOT_APPROVED')).toBe(true);
    expect(takeoverNotApproved(409, 'BLOCKED')).toBe(false);
  });
});

describe('re-reading the case after time away', () => {
  const here = { hiddenAt: null, stale: false };
  const LONG = CASE_RETURN_RELOAD_MS + 1;
  const step = (
    away: { hiddenAt: number | null; stale: boolean },
    visible: boolean,
    dialogOpen: boolean,
    at: number
  ) => caseAwayStep(away, { visible, dialogOpen, at });

  it('reloads on return after more than the limit, not before', () => {
    const left = step(here, false, false, 1_000);
    expect(left).toEqual({ hiddenAt: 1_000, stale: false, reload: false });
    expect(step(left, true, false, 1_000 + LONG)).toEqual({
      hiddenAt: null,
      stale: false,
      reload: true,
    });
    expect(step(left, true, false, 1_000 + LONG - 1).reload).toBe(false);
    expect(step(here, true, false, LONG).reload).toBe(false);
  });

  it('waits for an open dialog to close, then reloads once', () => {
    const back = step({ hiddenAt: 0, stale: false }, true, true, LONG);
    expect(back).toEqual({ hiddenAt: null, stale: true, reload: false });
    const closed = step(back, true, false, LONG + 5);
    expect(closed).toEqual({ hiddenAt: null, stale: false, reload: true });
    expect(step(closed, true, false, LONG + 9).reload).toBe(false);
  });

  it('counts from when the tab was first hidden', () => {
    const left = step(here, false, true, 10);
    expect(step(left, false, false, 5_000).hiddenAt).toBe(10);
  });
});

describe('SLA chips and tabs', () => {
  it('colours SLA states', () => {
    expect(slaChipTone('on_track')).toBe('ok');
    expect(slaChipTone('due_soon')).toBe('warn');
    expect(slaChipTone('overdue')).toBe('bad');
    expect(slaChipTone(null)).toBe('muted');
  });

  it('hides the audit tab unless allowed', () => {
    expect(visibleCaseTabs(false)).not.toContain('audit');
    expect(visibleCaseTabs(true)).toContain('audit');
    expect(resolveCaseTab('audit', false)).toBe('overview');
    expect(resolveCaseTab('audit', true)).toBe('audit');
    expect(resolveCaseTab('bank-contacts', false)).toBe('bank-contacts');
    expect(visibleCaseTabs(false)).toContain('brain');
    expect(resolveCaseTab('brain', false)).toBe('brain');
    expect(visibleCaseTabs(true, false)).not.toContain('brain');
    expect(resolveCaseTab('brain', true, false, false)).toBe('overview');
    expect(resolveCaseTab('nope', true)).toBe('overview');
    expect(resolveCaseTab(null, true)).toBe('overview');
  });
});

describe('inputs', () => {
  it('round-trips a local date-time', () => {
    const iso = '2026-10-20T10:30:00.000Z';
    expect(fromLocalInput(toLocalInput(iso))).toBe(iso);
    expect(toLocalInput(null)).toBe('');
    expect(fromLocalInput('')).toBeNull();
  });

  it('normalises an amount', () => {
    expect(normaliseAmount('150,000.50')).toBe('150000.50');
    expect(normaliseAmount('12.345')).toBeNull();
    expect(normaliseAmount('abc')).toBeNull();
  });
});

describe('detailsPatch', () => {
  const c = {
    bankCode: 'ENBD',
    product: 'Loan',
    amount: '1000',
    priority: 'normal' as CaseRecord['priority'],
    dueAt: '2026-10-20T10:30:45.678Z',
  };
  const form = {
    bank: 'ENBD',
    product: 'Loan',
    amount: '1000',
    priority: 'normal',
    due: toLocalInput(c.dueAt),
  };
  const read = (change: Partial<typeof form>, locked = false, over = {}) =>
    detailsPatch({ ...c, ...over }, { ...form, ...change }, locked);

  it('an untouched form sends nothing, the due seconds included', () => {
    expect(read({})).toEqual({ patch: {} });
  });
  it('a changed or cleared due date is sent', () => {
    const due = '2026-11-01T09:00';
    expect(read({ due })).toEqual({ patch: { due_at: fromLocalInput(due) } });
    expect(read({ due: '' })).toEqual({ patch: { due_at: null } });
    expect(read({ due: 'x' })).toEqual({ error: 'dueInvalid' });
  });
  it('an emptied product or amount is refused', () => {
    expect(read({ product: ' ' })).toEqual({
      error: 'cannotEmpty',
      field: 'product',
    });
    expect(read({ amount: '' })).toEqual({
      error: 'cannotEmpty',
      field: 'amount',
    });
    // Never set, or Compass's to change.
    expect(
      read({ product: '', amount: '' }, false, { product: null, amount: null })
    ).toEqual({ patch: {} });
    expect(read({ product: '', amount: '' }, true)).toEqual({ patch: {} });
  });
  it('sends what changed', () => {
    expect(
      read({ bank: 'FAB', product: 'Card', amount: '2,500', priority: 'high' })
    ).toEqual({
      patch: {
        bank_code: 'FAB',
        product: 'Card',
        amount: '2500',
        priority: 'high',
      },
    });
    expect(read({ amount: 'abc' })).toEqual({ error: 'amountInvalid' });
  });
});

describe('canTakeOver', () => {
  it('is for coordinators and team leads only (SQL 128)', () => {
    expect(canTakeOver('coordinator')).toBe(true);
    expect(canTakeOver('team_lead')).toBe(true);
    expect(canTakeOver('agent')).toBe(false);
    expect(canTakeOver('admin')).toBe(false);
    expect(canTakeOver('super_admin')).toBe(false);
  });
});

describe('allowedNextStages (130)', () => {
  const stages = [
    'Interested',
    'Data collection',
    'Review',
    'Submitted',
    'Approved',
    'Funded',
    'Unfunded',
    'Declined',
    'Withdrawn',
    'Closed',
  ];
  const lead = (stage: string) => ({ stage, groupId: null });
  const sub = (stage: string) => ({ stage, groupId: 'g1' });

  it('a lead moves among the pre stages or to Withdrawn only', () => {
    expect(allowedNextStages(lead('Interested'), stages)).toEqual([
      'Data collection',
      'Review',
      'Withdrawn',
    ]);
    expect(allowedNextStages(lead('Review'), stages)).not.toContain(
      'Submitted'
    );
  });

  it('a Withdrawn lead may only close; Closed goes nowhere', () => {
    expect(allowedNextStages(lead('Withdrawn'), stages)).toEqual(['Closed']);
    expect(allowedNextStages(lead('Closed'), stages)).toEqual([]);
  });

  it('a submission case never goes back to a pre stage', () => {
    expect(allowedNextStages(sub('Submitted'), stages)).toEqual([
      'Approved',
      'Funded',
      'Unfunded',
      'Declined',
      'Withdrawn',
      'Closed',
    ]);
    expect(allowedNextStages(sub('Declined'), stages)).toEqual(['Closed']);
  });

  it('a submission case still at a pre stage may move forward', () => {
    expect(allowedNextStages(sub('Review'), stages)).toContain('Submitted');
    expect(allowedNextStages(sub('Review'), stages)).toContain('Interested');
  });

  it('423: an open case at Approved moves on, to Funded or Unfunded among others', () => {
    expect(
      allowedNextStages({ ...sub('Approved'), closedAt: null }, stages)
    ).toEqual([
      'Submitted',
      'Funded',
      'Unfunded',
      'Declined',
      'Withdrawn',
      'Closed',
    ]);
  });

  it('423: a closed case only closes, a legacy closed approval included', () => {
    const closedAt = '2026-11-01T00:00:00Z';
    expect(allowedNextStages({ ...sub('Approved'), closedAt }, stages)).toEqual(
      ['Closed']
    );
    expect(allowedNextStages(sub('Funded'), stages)).toEqual(['Closed']);
    expect(allowedNextStages(sub('Unfunded'), stages)).toEqual(['Closed']);
    expect(allowedNextStages({ ...sub('Closed'), closedAt }, stages)).toEqual(
      []
    );
  });

  it('offers only configured stages', () => {
    expect(
      allowedNextStages(lead('Interested'), ['Interested', 'Review'])
    ).toEqual(['Review']);
  });
});

describe('outcomeReasonCodes', () => {
  it('offers NO_RESPONSE for Withdrawn only', () => {
    expect(outcomeReasonCodes('Withdrawn')).toContain('NO_RESPONSE');
    expect(outcomeReasonCodes('Declined')).not.toContain('NO_RESPONSE');
  });

  it('maps the 130 stage refusals', () => {
    expect(stageErrorKey(422, 'PRESUB_REENTRY')).toBe('presubReentry');
    expect(stageErrorKey(422, 'SUBMISSION_REQUIRED')).toBe(
      'submissionRequired'
    );
  });
});

describe('lead tabs (130)', () => {
  it('a lead cannot open the conversation tab', () => {
    expect(caseTabDisabled('conversation', true)).toBe(true);
    expect(caseTabDisabled('conversation', false)).toBe(false);
    expect(resolveCaseTab('conversation', false, true)).toBe('overview');
    expect(resolveCaseTab('conversation', false, false)).toBe('conversation');
  });
});

describe('reasonOwed', () => {
  const d = (over: Partial<CaseDetail>, c: Partial<CaseRecord> = {}) =>
    ({
      case: { closedAt: '2026-11-20T00:00:00Z', outcome: 'Declined', ...c },
      permissions: { canWrite: true, canReassign: false, canSeeAudit: false },
      outcomeReason: null,
      locked: false,
      ...over,
    }) as CaseDetail;
  it('names the outcome of a closed case with no reason yet', () => {
    expect(reasonOwed(d({}))).toBe('Declined');
    expect(reasonOwed(d({}, { stage: 'Closed', outcome: 'Withdrawn' }))).toBe(
      'Withdrawn'
    );
  });
  it('is null when there is nothing to record or nobody to record it', () => {
    for (const outcome of ['Approved', null])
      expect(reasonOwed(d({}, { outcome }))).toBeNull();
    expect(reasonOwed(d({}, { closedAt: null }))).toBeNull();
    expect(reasonOwed(d({ locked: true }))).toBeNull();
    expect(
      reasonOwed(
        d({
          outcomeReason: {
            reasonCode: 'OTHER',
            reasonText: null,
            createdAt: '',
          },
        })
      )
    ).toBeNull();
    expect(
      reasonOwed(
        d({
          permissions: {
            canWrite: false,
            canReassign: true,
            canSeeAudit: true,
            canSendToGroup: true,
          },
        })
      )
    ).toBeNull();
  });
});
