/**
 * The deal room summary's one tool, registered with 019a's assistant
 * safety layer (`lib/assist/*`, migration 120) in the shape of the case
 * Assistant's (`lib/case-assist/tools.ts`), with its own registry:
 *
 *   deal_room_summarise  WRITE  the room's new group messages, masked,
 *                               summarised by AI into the room's Team
 *                               notes (its `deal_room` kind channel,
 *                               whose messages a bank guest never reads)
 *
 * Only the agent work queue runs it (phase 3b, `deal_room_summary`
 * agent), as the approver, held, confirmed and consumed by the gate like
 * any supervised WRITE. Nothing here sends to the group, a guest or a
 * customer. docs/agents/agent-work.md.
 *
 * The parser is strict (exact keys, exact types): the run path re-reads
 * the stored arguments, and the gate compares their hash with the one
 * the person approved.
 */
import {
  ToolRegistry,
  type AutonomyMode,
  type ToolSpec,
} from '@/lib/assist/registry';

export const DEAL_ROOM_SUMMARY_MODE: AutonomyMode = 'supervised';

export const DEAL_ROOM_SUMMARY_TOOL = 'deal_room_summarise';
export type DealRoomSummaryTool = typeof DEAL_ROOM_SUMMARY_TOOL;

export interface DealRoomSummariseArgs {
  roomId: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `{roomId}` exactly, a uuid; anything else is null. */
export function parseDealRoomSummaryArgs(
  raw: unknown
): DealRoomSummariseArgs | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1 || !Object.hasOwn(raw, 'roomId')) return null;
  const roomId = (raw as { roomId: unknown }).roomId;
  return typeof roomId === 'string' && UUID.test(roomId) ? { roomId } : null;
}

/**
 * The registry the summary's guard uses: this tool and nothing else. A
 * tool missing here is DANGEROUS to the registry and has no handler, so
 * the router denies it.
 */
export const DEAL_ROOM_SUMMARY_TOOL_SPECS: Readonly<
  Record<DealRoomSummaryTool, ToolSpec>
> = {
  deal_room_summarise: {
    risk: 'WRITE',
    displayName: 'Summarise the deal room into its Team notes',
  },
};

export function dealRoomSummaryRegistry(): ToolRegistry {
  return new ToolRegistry(DEAL_ROOM_SUMMARY_TOOL_SPECS);
}
