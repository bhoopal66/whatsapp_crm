/**
 * The `meeting_tasks` agent (phase 4a), planning only: for each action
 * item 452's `agent_meeting_task_items` answers (a note taker session of
 * the workspace with notes ready, ended within MEETING_LOOKBACK_DAYS, an
 * index under MEETING_ITEMS_MAX that no meeting_tasks proposal ever
 * named, the person who sent the bot still live staff), one
 * `meeting_action_task` through `proposeMeetingTask`. Not a case agent:
 * no case, no withdrawal, no per-case cap; the SQL already de-duplicates,
 * and 436's `agent_proposals_one_open_record` refuses a racing second
 * one. This restates the answer's rules on each row so a stray row is
 * never proposed: only this workspace's sessions, only with a person to
 * ask, only a meeting that ended in the window, only an index the notes
 * hold and the tool takes, once per session and index. The proposal
 * holds the session id and the index, never words from the notes.
 * docs/agents/agent-work.md.
 */
import { MEETING_ITEMS_MAX } from '../tools/tools';

import { MEETING_LOOKBACK_DAYS } from './keys';

/** One row of 452's agent_meeting_task_items. */
export interface MeetingTaskRow {
  account_id: string;
  session_id: string;
  item_index: number;
  /** The action items the notes hold. */
  item_count: number;
  /** When the meeting ended (ISO). */
  ended_at: string;
  /** The session's requested_by while live staff; null: nobody. */
  assignee: string | null;
}

export interface MeetingTasksInput {
  accountId: string;
  rows: readonly MeetingTaskRow[];
  now: Date;
}

/** What `proposeMeetingTask` is called with, bar the workspace. */
export interface PlannedMeetingTask {
  sessionId: string;
  itemIndex: number;
  itemCount: number;
  endedAt: string;
  assignee: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The items the agent proposes in one workspace, in the rows' order. */
export function planMeetingTasks(
  input: MeetingTasksInput
): PlannedMeetingTask[] {
  const now = input.now.getTime();
  const seen = new Set<string>();
  const out: PlannedMeetingTask[] = [];
  for (const row of input.rows) {
    // Tenancy: whatever came back, only this workspace's sessions count.
    if (row.account_id !== input.accountId) continue;
    if (typeof row.session_id !== 'string' || row.session_id === '') continue;
    if (typeof row.assignee !== 'string' || row.assignee === '') continue;
    const i = row.item_index;
    if (
      !Number.isSafeInteger(i) ||
      i < 0 ||
      i >= MEETING_ITEMS_MAX ||
      !Number.isSafeInteger(row.item_count) ||
      i >= row.item_count
    )
      continue;
    const ended =
      typeof row.ended_at === 'string' ? Date.parse(row.ended_at) : NaN;
    if (
      !Number.isFinite(ended) ||
      ended > now ||
      ended <= now - MEETING_LOOKBACK_DAYS * DAY_MS
    )
      continue;
    const key = `${row.session_id.toLowerCase()}:${i}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      sessionId: row.session_id,
      itemIndex: i,
      itemCount: row.item_count,
      endedAt: row.ended_at,
      assignee: row.assignee,
    });
  }
  return out;
}
