import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CASE_ASSIST_ERROR_CODES } from '@/lib/case-assist/handlers';
import { DEAL_ROOM_SUMMARY_ERROR_CODES } from '@/lib/deal-room-summary/handlers';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';

import { RAISE_RULE } from './trust';
import {
  agentLabel,
  approvedRatio,
  canApproveAt,
  effectiveLevel,
  FAILURE_CODES,
  failureCode,
  parseScope,
  percent,
  PROPOSAL_STATUSES,
  proposalAction,
  proposalHref,
  raiseBlock,
  timeLeft,
  trackRecords,
  runAgainState,
} from './view';

const CASE = '33333333-3333-4333-8333-333333333333';
const ROOM = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const NOW = new Date('2026-12-13T12:00:00Z');
const ago = (days: number) =>
  new Date(NOW.getTime() - days * 86_400_000).toISOString();

describe('FAILURE_CODES', () => {
  it('lists every code a failed run can store, and nothing else', () => {
    const source = readFileSync(
      join(process.cwd(), 'src/lib/agent-work/proposals.ts'),
      'utf8'
    );
    const own = [...source.matchAll(/errorCode: '([A-Z_]+)'/g)].map(
      (m) => m[1]
    );
    expect(own).toContain('HASH_MISMATCH');
    // And the one the sweep writes for a run that was cut off.
    const swept = [
      ...readFileSync(
        join(process.cwd(), 'supabase/migrations/437_agent_run_lost.sql'),
        'utf8'
      ).matchAll(/error_code = '([A-Z_]+)'/g),
    ].map((m) => m[1]);
    expect(swept).toEqual(['RUN_LOST']);
    expect([...FAILURE_CODES].sort()).toEqual(
      [
        ...new Set([
          ...CASE_ASSIST_ERROR_CODES.map((c) => c.toUpperCase()),
          ...DEAL_ROOM_SUMMARY_ERROR_CODES.map((c) => c.toUpperCase()),
          ...own,
          ...swept,
        ]),
      ].sort()
    );
  });
  it('has a sentence for each in every language, never the code itself', () => {
    for (const [locale, words] of Object.entries({
      en: en.AgentWork.failures,
      ar: ar.AgentWork.failures,
      ko: ko.AgentWork.failures,
    })) {
      expect(Object.keys(words).sort(), locale).toEqual(
        [...FAILURE_CODES].sort()
      );
      for (const [code, text] of Object.entries(words)) {
        expect(text.length, `${locale} ${code}`).toBeGreaterThan(5);
        // No raw code, and no placeholder: the row stores no detail.
        expect(text, `${locale} ${code}`).not.toMatch(/[A-Z]{3,}_|[{}]/);
      }
    }
  });
  it('reads an unknown or missing code as FAILED', () => {
    expect(failureCode('FORM_NOT_FLATTENED')).toBe('FORM_NOT_FLATTENED');
    expect(failureCode('MASKING_FAILED')).toBe('MASKING_FAILED');
    expect(failureCode('SOMETHING_NEW')).toBe('FAILED');
    expect(failureCode(null)).toBe('FAILED');
  });
});

describe('PROPOSAL_STATUSES', () => {
  it("equals 428's status CHECK", () => {
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/428_agent_work.sql'),
      'utf8'
    );
    const check =
      /agent_proposals_status_check CHECK \(\s*status IN \(([^)]*)\)/.exec(sql);
    expect(check).not.toBeNull();
    const listed = [...check![1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
    expect([...listed].sort()).toEqual([...PROPOSAL_STATUSES].sort());
  });
});

describe('parseScope', () => {
  it('defaults to mine and refuses anything else', () => {
    expect(parseScope(null)).toBe('mine');
    expect(parseScope('')).toBe('mine');
    expect(parseScope('mine')).toBe('mine');
    expect(parseScope('team')).toBe('team');
    expect(parseScope('all')).toBeNull();
  });
});

describe('proposalAction', () => {
  it('reads a stage move and a note from their arguments', () => {
    expect(
      proposalAction('case_move_stage', {
        caseId: CASE,
        from: 'Interested',
        to: 'Submitted',
      })
    ).toEqual({ kind: 'move_stage', from: 'Interested', to: 'Submitted' });
    expect(
      proposalAction('case_add_note', { caseId: CASE, body: ' Chase it ' })
    ).toEqual({ kind: 'add_note', note: 'Chase it' });
  });

  it('reads a task with its title and due time, if any', () => {
    expect(
      proposalAction('case_task_create', {
        caseId: CASE,
        title: 'Collect Passport copy',
        dueAt: '2026-12-14T12:00:00.000Z',
      })
    ).toEqual({
      kind: 'create_task',
      title: 'Collect Passport copy',
      dueAt: '2026-12-14T12:00:00.000Z',
    });
    expect(
      proposalAction('case_task_create', { caseId: CASE, title: 'Call' })
    ).toEqual({ kind: 'create_task', title: 'Call', dueAt: null });
    expect(
      proposalAction('case_task_create', { caseId: CASE, title: ' ' })
    ).toEqual({ kind: 'other' });
  });

  it('reads a case file build, which carries nothing but the case', () => {
    expect(proposalAction('case_file_build', { caseId: CASE })).toEqual({
      kind: 'build_file',
    });
    expect(proposalAction('case_file_build', {})).toEqual({ kind: 'other' });
  });

  it('reads a deal room summary as its room, and nothing else', () => {
    expect(proposalAction('deal_room_summarise', { roomId: ROOM })).toEqual({
      kind: 'summarise_room',
      roomId: ROOM,
    });
    expect(
      proposalAction('deal_room_summarise', { roomId: ROOM.toUpperCase() })
    ).toEqual({ kind: 'summarise_room', roomId: ROOM });
    for (const args of [{}, { roomId: '../x' }, { roomId: 42 }, null])
      expect(proposalAction('deal_room_summarise', args)).toEqual({
        kind: 'other',
      });
  });

  it('says nothing more than "an action" for any other shape', () => {
    expect(proposalAction('case_move_stage', { caseId: CASE })).toEqual({
      kind: 'other',
    });
    expect(proposalAction('case_add_note', { body: '' })).toEqual({
      kind: 'other',
    });
    expect(proposalAction('chat_set_tag', { tag: 'x' })).toEqual({
      kind: 'other',
    });
    expect(proposalAction('case_add_note', null)).toEqual({ kind: 'other' });
  });
});

describe('timeLeft', () => {
  const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
  it('answers the largest whole unit, rounded down', () => {
    expect(timeLeft(at(6.9 * 86_400_000), NOW)).toEqual({
      unit: 'days',
      n: 6,
    });
    expect(timeLeft(at(86_400_000 - 1), NOW)).toEqual({
      unit: 'hours',
      n: 23,
    });
    expect(timeLeft(at(59 * 60_000), NOW)).toEqual({
      unit: 'minutes',
      n: 59,
    });
    expect(timeLeft(at(10_000), NOW)).toEqual({ unit: 'minutes', n: 1 });
  });
  it('is expired at or after the time, or for a bad time', () => {
    expect(timeLeft(at(0), NOW)).toEqual({ unit: 'expired' });
    expect(timeLeft(at(-5), NOW)).toEqual({ unit: 'expired' });
    expect(timeLeft('not a date', NOW)).toEqual({ unit: 'expired' });
  });
});

describe('effectiveLevel and canApproveAt', () => {
  it('reads a missing or bad row as ask, and never-auto as never auto', () => {
    expect(effectiveLevel('case_add_note', undefined)).toBe('ask');
    expect(effectiveLevel('case_add_note', 'always')).toBe('ask');
    expect(effectiveLevel('case_add_note', 'suggest')).toBe('suggest');
    expect(effectiveLevel('case_add_note', 'auto')).toBe('auto');
    expect(effectiveLevel('send_message', 'auto')).toBe('ask');
  });
  it('offers approve unless the tool is suggest', () => {
    expect(canApproveAt('suggest')).toBe(false);
    expect(canApproveAt('ask')).toBe(true);
    expect(canApproveAt('auto')).toBe(true);
  });
});

describe('trackRecords', () => {
  it('counts as agent_tool_trust_set does: settled outcomes in the window, a failed run approved', () => {
    const rows = [
      { tool: 'case_add_note', status: 'executed', decided_at: ago(2) },
      { tool: 'case_add_note', status: 'failed', decided_at: ago(3) },
      { tool: 'case_add_note', status: 'rejected', decided_at: ago(4) },
      // An approval not run yet, or never run: counted neither way.
      { tool: 'case_add_note', status: 'approved', decided_at: ago(1) },
      { tool: 'case_add_note', status: 'running', decided_at: ago(1) },
      { tool: 'case_add_note', status: 'expired', decided_at: ago(1) },
      // Not decided by a person, or outside the window: not counted.
      { tool: 'case_add_note', status: 'proposed', decided_at: null },
      { tool: 'case_add_note', status: 'expired', decided_at: null },
      {
        tool: 'case_add_note',
        status: 'executed',
        decided_at: ago(RAISE_RULE.windowDays + 1),
      },
      { tool: 'case_move_stage', status: 'rejected', decided_at: ago(1) },
    ];
    const m = trackRecords(rows, NOW);
    expect(m.get('case_add_note')).toEqual({ decided: 3, approved: 2 });
    expect(m.get('case_move_stage')).toEqual({ decided: 1, approved: 0 });
    expect(m.has('chat_set_tag')).toBe(false);
  });
});

describe('approvedRatio and percent', () => {
  it('is null with nothing decided and never rounds up to the rule', () => {
    expect(approvedRatio({ decided: 0, approved: 0 })).toBeNull();
    expect(percent(approvedRatio({ decided: 20, approved: 19 }))).toBe(95);
    expect(percent(approvedRatio({ decided: 1000, approved: 949 }))).toBe(94);
    expect(percent(null)).toBeNull();
  });
});

describe('raiseBlock', () => {
  it('is null once the record meets the rule, for an admin', () => {
    expect(
      raiseBlock('admin', 'case_add_note', { decided: 20, approved: 19 })
    ).toBeNull();
    expect(
      raiseBlock('owner', 'case_add_note', { decided: 40, approved: 40 })
    ).toBeNull();
  });
  it('says what the track record still lacks', () => {
    expect(
      raiseBlock('admin', 'case_add_note', { decided: 12, approved: 12 })
    ).toEqual({ why: 'track_record', needDecided: 8, rateTooLow: false });
    expect(
      raiseBlock('admin', 'case_add_note', { decided: 21, approved: 19 })
    ).toEqual({ why: 'track_record', needDecided: 0, rateTooLow: true });
    expect(
      raiseBlock('admin', 'case_add_note', { decided: 0, approved: 0 })
    ).toEqual({ why: 'track_record', needDecided: 20, rateTooLow: false });
  });
  it('says never for a never-auto tool, whatever its record', () => {
    expect(
      raiseBlock('owner', 'send_message', { decided: 50, approved: 50 })
    ).toEqual({ why: 'never' });
  });
  it('says role below admin', () => {
    expect(
      raiseBlock('team_leader', 'case_add_note', { decided: 50, approved: 50 })
    ).toEqual({ why: 'role' });
  });
});

describe('agentLabel', () => {
  it('turns a key into words', () => {
    expect(agentLabel('case_agent')).toBe('Case agent');
    expect(agentLabel('x')).toBe('X');
  });
});

describe('runAgainState', () => {
  const p = (
    over: Partial<{ status: string; decidedByMe: boolean; canApprove: boolean }>
  ) => ({
    status: 'approved',
    decidedByMe: true,
    canApprove: true,
    ...over,
  });
  it('offers Run again to the approver while the tool may still run', () => {
    expect(runAgainState(p({}))).toBe('run');
  });
  it('offers only a suggestion note once the tool was lowered to suggest', () => {
    expect(runAgainState(p({ canApprove: false }))).toBe('suggest');
  });
  it("offers nothing on someone else's approval or any other status", () => {
    expect(runAgainState(p({ decidedByMe: false }))).toBeNull();
    for (const status of [
      'proposed',
      'running',
      'executed',
      'failed',
      'expired',
      'rejected',
    ])
      expect(runAgainState(p({ status }))).toBeNull();
  });
});

describe('proposalHref', () => {
  it("opens a case's proposal on the case, a room summary on the room", () => {
    expect(
      proposalHref({ case_id: CASE, action: { kind: 'build_file' } })
    ).toBe(`/cases/${CASE}`);
    expect(
      proposalHref({
        case_id: null,
        action: { kind: 'summarise_room', roomId: ROOM },
      })
    ).toBe(`/chat/rooms/${ROOM}`);
    expect(proposalHref({ case_id: null, action: { kind: 'other' } })).toBe(
      null
    );
  });
});
