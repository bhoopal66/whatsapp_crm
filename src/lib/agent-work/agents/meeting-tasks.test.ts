import { describe, expect, it } from 'vitest';

import { MEETING_ITEMS_MAX } from '../tools/tools';

import { MEETING_LOOKBACK_DAYS } from './keys';
import { planMeetingTasks, type MeetingTaskRow } from './meeting-tasks';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const S2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const SENDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NOW = new Date('2026-12-17T10:00:00.000Z');
const ENDED = '2026-12-16T09:30:00.123456+00:00';
const DAY_MS = 24 * 60 * 60 * 1000;

const row = (over: Partial<MeetingTaskRow> = {}): MeetingTaskRow => ({
  account_id: A,
  session_id: S1,
  item_index: 0,
  item_count: 3,
  ended_at: ENDED,
  assignee: SENDER,
  ...over,
});

const plan = (rows: MeetingTaskRow[]) =>
  planMeetingTasks({ accountId: A, rows, now: NOW });

describe('planMeetingTasks', () => {
  it('proposes each item the answer names, to the person who sent the bot', () => {
    expect(
      plan([row(), row({ item_index: 2 }), row({ session_id: S2 })])
    ).toEqual([
      {
        sessionId: S1,
        itemIndex: 0,
        itemCount: 3,
        endedAt: ENDED,
        assignee: SENDER,
      },
      {
        sessionId: S1,
        itemIndex: 2,
        itemCount: 3,
        endedAt: ENDED,
        assignee: SENDER,
      },
      {
        sessionId: S2,
        itemIndex: 0,
        itemCount: 3,
        endedAt: ENDED,
        assignee: SENDER,
      },
    ]);
  });

  it("never proposes another workspace's session", () => {
    expect(plan([row({ account_id: B })])).toEqual([]);
  });

  it('leaves out a session with nobody to ask', () => {
    for (const assignee of [null, ''])
      expect(plan([row({ assignee })])).toEqual([]);
  });

  it('takes only an index the notes hold and the tool takes', () => {
    for (const [item_index, item_count] of [
      [-1, 3],
      [3, 3],
      [1.5, 3],
      [NaN, 3],
      [MEETING_ITEMS_MAX, MEETING_ITEMS_MAX + 5],
      [0, 0],
      [0, NaN],
    ])
      expect(
        plan([row({ item_index, item_count })]),
        `${item_index} of ${item_count}`
      ).toEqual([]);
    // The last index the tool takes, of a longer list.
    expect(
      plan([
        row({
          item_index: MEETING_ITEMS_MAX - 1,
          item_count: MEETING_ITEMS_MAX + 5,
        }),
      ])
    ).toHaveLength(1);
  });

  it('takes only a meeting that ended in the window, not one in the future', () => {
    const at = (ms: number) => new Date(ms).toISOString();
    const edge = NOW.getTime() - MEETING_LOOKBACK_DAYS * DAY_MS;
    for (const ended_at of [at(edge), at(edge - 1), at(NOW.getTime() + 1), 'x'])
      expect(plan([row({ ended_at })]), ended_at).toEqual([]);
    for (const ended_at of [at(edge + 1), at(NOW.getTime())])
      expect(plan([row({ ended_at })]), ended_at).toHaveLength(1);
  });

  it('proposes an item once, even if the answer repeats it', () => {
    expect(
      plan([row(), row({ session_id: S1.toUpperCase() }), row()])
    ).toHaveLength(1);
  });
});
