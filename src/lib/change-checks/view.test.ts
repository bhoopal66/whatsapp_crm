import { describe, expect, it } from 'vitest';

import type { AccountRole } from '@/lib/auth/roles';

import {
  changeChecksView,
  closedSince,
  OPEN_FINDINGS_MAX,
  parseChangeChecks,
} from './view';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'f-1',
  account_id: 'a1',
  case_id: 'c1',
  check_key: 'case_stage_docs_missing',
  status: 'open',
  maker_user_id: 'u-maker',
  checker_user_id: 'u-checker',
  evidence: { to_stage: 'Approved', doc_count: 3, doc_keys: ['eid', 'pp'] },
  created_at: '2026-12-13T10:00:00Z',
  resolved_at: null,
  dismissed_by: null,
  ...over,
});
const agent: { userId: string; accountId: string; role: AccountRole } = {
  userId: 'u-other',
  accountId: 'a1',
  role: 'agent',
};

describe('changeChecksView', () => {
  it('shapes a finding from its evidence, with no text of its own', () => {
    const v = changeChecksView([row()], agent, 'c1');
    expect(v.open).toEqual([
      expect.objectContaining({
        id: 'f-1',
        checkKey: 'case_stage_docs_missing',
        toStage: 'Approved',
        docCount: 3,
        docKeys: ['eid', 'pp'],
        taskCount: null,
        viaAgent: false,
        canDismiss: false,
      }),
    ]);
    expect(v.closed).toEqual([]);
  });

  it('lets the maker, the checker and an owner/admin dismiss; nobody a closed one', () => {
    const can = (caller: typeof agent, over = {}) =>
      changeChecksView([row(over)], caller, 'c1');
    expect(can({ ...agent, userId: 'u-maker' }).open[0].canDismiss).toBe(true);
    expect(can({ ...agent, userId: 'u-checker' }).open[0].canDismiss).toBe(
      true
    );
    expect(can({ ...agent, role: 'admin' }).open[0].canDismiss).toBe(true);
    expect(can({ ...agent, role: 'owner' }).open[0].canDismiss).toBe(true);
    expect(can({ ...agent, role: 'team_leader' }).open[0].canDismiss).toBe(
      false
    );
    const resolved = { status: 'resolved', resolved_at: '2026-12-14T00:00Z' };
    expect(
      can({ ...agent, role: 'admin' }, resolved).closed[0].canDismiss
    ).toBe(false);
  });

  it('a finding with no maker or checker is not dismissable by a nobody', () => {
    const v = changeChecksView(
      [row({ maker_user_id: null, checker_user_id: null })],
      { ...agent, userId: '' },
      'c1'
    );
    expect(v.open[0].canDismiss).toBe(false);
  });

  it('drops rows of another workspace or case, unknown checks and statuses', () => {
    const v = changeChecksView(
      [
        row({ id: 'x1', account_id: 'a2' }),
        row({ id: 'x2', case_id: 'c2' }),
        row({ id: 'x3', check_key: 'made_up' }),
        row({ id: 'x4', status: 'gone' }),
        null,
        row({ id: 'ok' }),
      ],
      agent,
      'c1'
    );
    expect(v.open.map((f) => f.id)).toEqual(['ok']);
  });

  it('splits open from closed, newest first, and caps the open list', () => {
    const v = changeChecksView(
      [
        row({ id: 'o-old', created_at: '2026-12-01T00:00:00Z' }),
        row({ id: 'o-new', created_at: '2026-12-10T00:00:00Z' }),
        row({
          id: 'd',
          status: 'dismissed',
          resolved_at: '2026-12-05T00:00:00Z',
          dismissed_by: 'u-maker',
        }),
        row({
          id: 'r',
          status: 'resolved',
          resolved_at: '2026-12-12T00:00:00Z',
        }),
      ],
      agent,
      'c1'
    );
    expect(v.open.map((f) => f.id)).toEqual(['o-new', 'o-old']);
    expect(v.closed.map((f) => f.id)).toEqual(['r', 'd']);
    expect(v.closed[1].dismissedBy).toBe('u-maker');
    const many = Array.from({ length: OPEN_FINDINGS_MAX + 5 }, (_, i) =>
      row({ id: `o${i}` })
    );
    expect(changeChecksView(many, agent, 'c1').open).toHaveLength(
      OPEN_FINDINGS_MAX
    );
  });

  it('reads the task, file and agent evidence', () => {
    const [tasks, expired] = changeChecksView(
      [
        row({
          id: 't',
          check_key: 'case_final_open_tasks',
          evidence: { to_stage: 'Funded', task_count: 2, task_ids: ['x'] },
          created_at: '2026-12-13T11:00:00Z',
        }),
        row({
          id: 'e',
          check_key: 'case_file_expired_passed',
          evidence: {
            file_id: 'file-1',
            doc_key: 'passport',
            expires_on: '2026-11-01',
            passed_at: '2026-12-01T08:00:00Z',
            agent_proposal_id: 'p-1',
            agent: 'case_agent',
          },
        }),
      ],
      agent,
      'c1'
    ).open;
    expect(tasks).toMatchObject({ taskCount: 2, toStage: 'Funded' });
    expect(expired).toMatchObject({
      docKey: 'passport',
      expiresOn: '2026-11-01',
      passedAt: '2026-12-01T08:00:00Z',
      viaAgent: true,
    });
  });
});

describe('closedSince', () => {
  it('is 30 days back', () => {
    expect(closedSince(new Date('2026-12-31T00:00:00Z'))).toBe(
      '2026-12-01T00:00:00.000Z'
    );
  });
});

describe('parseChangeChecks', () => {
  it('reads the route answer and drops malformed findings', () => {
    const good = changeChecksView([row()], agent, 'c1').open[0];
    expect(parseChangeChecks({ open: [good, { id: 1 }], closed: [] })).toEqual({
      open: [good],
      closed: [],
    });
    expect(parseChangeChecks({ open: [] })).toBeNull();
    expect(parseChangeChecks(null)).toBeNull();
  });
});
