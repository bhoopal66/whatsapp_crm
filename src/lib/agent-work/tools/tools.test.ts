import { describe, expect, it } from 'vitest';

import { CONCEPTS } from '@/lib/ontology/concepts';
import { TASK_TITLE_MAX } from '@/lib/tasks/types';

import {
  dayOf,
  flowFailureDue,
  flowFailureTitle,
  meetingTaskDue,
  meetingTaskTitle,
  oneLine,
} from './task-text';
import {
  AGENT_TASK_TOOL_SPECS,
  agentTaskRegistry,
  FLOW_FAILURE_CONCEPT,
  isAgentTaskTool,
  MEETING_ITEMS_MAX,
  MEETING_TASK_CONCEPT,
  parseAgentTaskArgs,
  parseFlowFailureArgs,
  parseMeetingTaskArgs,
  recordIdOf,
} from './tools';

const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const FLOW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const SINCE = '2026-12-10T08:00:00.000Z';

describe('the records the proposals are on', () => {
  it("are the ontology's concepts of the tables the handlers read", () => {
    const tableOf = (id: string) => CONCEPTS.find((c) => c.id === id)?.table;
    // A note taker session, not an in-app video meeting (`meeting`).
    expect(tableOf(MEETING_TASK_CONCEPT)).toBe('notetaker_sessions');
    expect(tableOf(FLOW_FAILURE_CONCEPT)).toBe('flows');
  });
});

describe('parseMeetingTaskArgs', () => {
  it('takes {sessionId, itemIndex} exactly, the index an integer 0 ≤ i < 10', () => {
    expect(MEETING_ITEMS_MAX).toBe(10);
    for (const itemIndex of [0, 9])
      expect(parseMeetingTaskArgs({ sessionId: SESSION, itemIndex })).toEqual({
        sessionId: SESSION,
        itemIndex,
      });
    for (const raw of [
      null,
      [],
      'x',
      {},
      { sessionId: SESSION },
      { sessionId: SESSION, itemIndex: 10 },
      { sessionId: SESSION, itemIndex: -1 },
      { sessionId: SESSION, itemIndex: 1.5 },
      { sessionId: SESSION, itemIndex: '1' },
      { sessionId: SESSION, itemIndex: Number.NaN },
      { sessionId: 'not-a-uuid', itemIndex: 1 },
      // Never the item's words: an extra key is refused.
      { sessionId: SESSION, itemIndex: 1, task: 'Call the bank' },
    ])
      expect(parseMeetingTaskArgs(raw), JSON.stringify(raw)).toBeNull();
  });
});

describe('parseFlowFailureArgs', () => {
  it('takes {flowId, since} exactly, since as toISOString writes it', () => {
    expect(parseFlowFailureArgs({ flowId: FLOW, since: SINCE })).toEqual({
      flowId: FLOW,
      since: SINCE,
    });
    for (const since of [
      '2026-12-10',
      '2026-12-10T08:00:00Z',
      '2026-12-10T12:00:00.000+04:00',
      '2026-02-30T08:00:00.000Z',
      'yesterday',
      Date.parse(SINCE),
      null,
    ])
      expect(
        parseFlowFailureArgs({ flowId: FLOW, since }),
        String(since)
      ).toBeNull();
    for (const raw of [
      null,
      { flowId: FLOW },
      { flowId: 'x', since: SINCE },
      // Never the flow's name: an extra key is refused.
      { flowId: FLOW, since: SINCE, name: 'Welcome' },
    ])
      expect(parseFlowFailureArgs(raw), JSON.stringify(raw)).toBeNull();
  });
});

describe('the task tools registry', () => {
  it('holds the two WRITE tools and nothing else', () => {
    expect(Object.keys(AGENT_TASK_TOOL_SPECS).sort()).toEqual([
      'flow_failure_task',
      'meeting_action_task',
    ]);
    const registry = agentTaskRegistry();
    expect(registry.risk('meeting_action_task')).toBe('WRITE');
    expect(registry.risk('flow_failure_task')).toBe('WRITE');
    expect(registry.risk('case_add_note')).toBe('DANGEROUS');
    expect(isAgentTaskTool('meeting_action_task')).toBe(true);
    expect(isAgentTaskTool('deal_room_summarise')).toBe(false);
  });

  it('parses by tool and names the record the arguments are on', () => {
    const m = parseAgentTaskArgs('meeting_action_task', {
      sessionId: SESSION,
      itemIndex: 2,
    });
    expect(m && recordIdOf('meeting_action_task', m)).toBe(SESSION);
    const f = parseAgentTaskArgs('flow_failure_task', {
      flowId: FLOW,
      since: SINCE,
    });
    expect(f && recordIdOf('flow_failure_task', f)).toBe(FLOW);
    expect(
      parseAgentTaskArgs('flow_failure_task', {
        sessionId: SESSION,
        itemIndex: 2,
      })
    ).toBeNull();
  });
});

describe('the task words', () => {
  it('makes an action item one trimmed line within the title limit', () => {
    expect(oneLine('  Send the\n offer\r\n\tletter  ')).toBe(
      'Send the offer letter'
    );
    expect(meetingTaskTitle(' Call\nthe bank ')).toBe('Call the bank');
    expect(meetingTaskTitle(' \n ')).toBeNull();
    const long = meetingTaskTitle('😀'.repeat(400))!;
    expect([...long]).toHaveLength(TASK_TITLE_MAX);
    expect(long.endsWith('…')).toBe(true);
  });

  it('is due at the end of an exact date in Dubai, and otherwise not at all', () => {
    // 23:59:59 in Asia/Dubai (UTC+4).
    expect(meetingTaskDue('2026-12-20')).toBe('2026-12-20T19:59:59.000Z');
    expect(meetingTaskDue(' 2026-12-20 ')).toBe('2026-12-20T19:59:59.000Z');
    expect(meetingTaskDue('2026-03-08', 'America/New_York')).toBe(
      '2026-03-09T03:59:59.000Z'
    );
    for (const due of [
      null,
      undefined,
      '',
      'next week',
      'Friday',
      '20/12/2026',
      '2026-12-20T10:00',
      '2026-02-30',
    ])
      expect(meetingTaskDue(due), String(due)).toBeNull();
  });

  it('says how often a flow failed since when, and at which step, within the limit', () => {
    expect(
      flowFailureTitle({
        name: 'Welcome',
        failed: 3,
        since: SINCE,
        lastStep: 'ask_name',
      })
    ).toBe(
      'Flow Welcome failed 3 times since 2026-12-10, last at step ask_name'
    );
    expect(
      flowFailureTitle({
        name: 'Welcome',
        failed: 1,
        since: SINCE,
        lastStep: null,
      })
    ).toBe('Flow Welcome failed 1 time since 2026-12-10');
    // The date is Dubai's: 22:00 UTC is the next day there.
    expect(dayOf('2026-12-10T22:00:00.000Z')).toBe('2026-12-11');
    expect(dayOf('nope')).toBeNull();
    const long = flowFailureTitle({
      name: 'N'.repeat(500),
      failed: 12,
      since: SINCE,
      lastStep: 'step\nkey',
    });
    expect([...long].length).toBeLessThanOrEqual(TASK_TITLE_MAX);
    expect(long).toMatch(
      /…\s+failed 12 times since 2026-12-10, last at step step key$/
    );
  });

  it('is due the next day at 09:00 in Dubai', () => {
    expect(flowFailureDue(new Date('2026-12-17T10:00:00Z'))).toBe(
      '2026-12-18T05:00:00.000Z'
    );
    // 21:00 UTC is already the 18th in Dubai.
    expect(flowFailureDue(new Date('2026-12-17T21:00:00Z'))).toBe(
      '2026-12-19T05:00:00.000Z'
    );
  });
});
