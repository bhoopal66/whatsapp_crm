/**
 * The `deal_room_summary` agent (phase 3b), planning only: for each open
 * deal room 436's `agent_deal_room_summary_rooms` answers (at least
 * SUMMARY_MIN_MESSAGES new group messages since its last summary note,
 * or since it opened; a staff manager of the room to ask; no open
 * proposal, none decided without a summary in the last
 * SUMMARY_RETRY_HOURS), one `deal_room_summarise` on the room, through
 * `proposeDealRoomSummary`. Not a case agent: no case, no withdrawal,
 * no per-case cap; the SQL already de-duplicates, and 436's
 * `agent_proposals_one_open_record` refuses a second open one. This
 * restates the answer's rules so a stray row is never proposed: only
 * this workspace's rooms, only with a person to ask, only at the
 * minimum, once per room. The proposal holds the room id and the count,
 * never text; the AI is called only when the person approves.
 * docs/agents/agent-work.md.
 */
import { SUMMARY_MIN_MESSAGES } from './keys';

/** One row of 436's agent_deal_room_summary_rooms. */
export interface DealRoomSummaryRow {
  account_id: string;
  room_id: string;
  /** Where the last summary ended, else the room's opening (ISO). */
  since: string;
  new_messages: number;
  /** The room's staff manager who would be asked; null: nobody. */
  assignee: string | null;
}

export interface DealRoomSummaryInput {
  accountId: string;
  rows: readonly DealRoomSummaryRow[];
}

/** What `proposeDealRoomSummary` is called with, bar the workspace. */
export interface PlannedRoomSummary {
  roomId: string;
  newMessages: number;
  assignee: string;
}

/** The summaries the agent proposes in one workspace, in the rows' order. */
export function planDealRoomSummary(
  input: DealRoomSummaryInput
): PlannedRoomSummary[] {
  const seen = new Set<string>();
  const out: PlannedRoomSummary[] = [];
  for (const row of input.rows) {
    // Tenancy: whatever came back, only this workspace's rooms count.
    if (row.account_id !== input.accountId) continue;
    if (typeof row.room_id !== 'string' || row.room_id === '') continue;
    if (typeof row.assignee !== 'string' || row.assignee === '') continue;
    if (
      !Number.isSafeInteger(row.new_messages) ||
      row.new_messages < SUMMARY_MIN_MESSAGES
    )
      continue;
    if (seen.has(row.room_id)) continue;
    seen.add(row.room_id);
    out.push({
      roomId: row.room_id,
      newMessages: row.new_messages,
      assignee: row.assignee,
    });
  }
  return out;
}
