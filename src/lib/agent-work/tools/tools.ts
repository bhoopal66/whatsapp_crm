/**
 * Phase 4a's two queue tools (docs/agents/agent-work.md, "Phase 4a"),
 * registered with 019a's assistant safety layer (`lib/assist/*`,
 * migration 120) in the shape of the deal room summary's
 * (`lib/deal-room-summary/tools.ts`), with their own registry:
 *
 *   meeting_action_task  WRITE  one action item of a note taker session's
 *                               notes becomes the approver's own task
 *   flow_failure_task    WRITE  a flow's failed runs since a time become
 *                               the approver's own task to look at it
 *
 * Only the agent work queue runs them, as the approver, held, confirmed
 * and consumed by the gate like any supervised WRITE. Rule-based: no AI
 * call, and nothing is sent to a customer, a team chat or a deal room.
 *
 * The arguments are ids and a number or a time, never text: the words
 * are read at run time through the approver's own client. The parsers
 * are strict (exact keys, exact types): the run path re-reads the
 * stored arguments, and the gate compares their hash with the one the
 * person approved.
 */
import {
  ToolRegistry,
  type AutonomyMode,
  type ToolSpec,
} from '@/lib/assist/registry';

export const AGENT_TASK_MODE: AutonomyMode = 'supervised';

export const MEETING_TASK_TOOL = 'meeting_action_task';
export const FLOW_FAILURE_TOOL = 'flow_failure_task';
export const AGENT_TASK_TOOLS = [MEETING_TASK_TOOL, FLOW_FAILURE_TOOL] as const;
export type AgentTaskTool = (typeof AGENT_TASK_TOOLS)[number];

/** The record each tool's proposal is on (`agent_proposals.concept`). */
export const MEETING_TASK_CONCEPT = 'notetaker_session';
export const FLOW_FAILURE_CONCEPT = 'flow';

/** The action items of one session the queue proposes, by index: 0 ≤ i < 10. */
export const MEETING_ITEMS_MAX = 10;

export interface MeetingTaskArgs {
  sessionId: string;
  itemIndex: number;
}

export interface FlowFailureArgs {
  flowId: string;
  /** The first failure counted, exactly as `toISOString` writes it. */
  since: string;
}

export interface AgentTaskArgs {
  meeting_action_task: MeetingTaskArgs;
  flow_failure_task: FlowFailureArgs;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A plain object with exactly these keys, else null. */
function exactly(raw: unknown, keys: readonly string[]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const own = Object.keys(raw);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(raw, k))
    ? (raw as Record<string, unknown>)
    : null;
}

/** `{sessionId, itemIndex}` exactly: a uuid and an integer 0 ≤ i < MEETING_ITEMS_MAX. */
export function parseMeetingTaskArgs(raw: unknown): MeetingTaskArgs | null {
  const o = exactly(raw, ['sessionId', 'itemIndex']);
  if (!o) return null;
  const { sessionId, itemIndex } = o;
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
  if (
    typeof itemIndex !== 'number' ||
    !Number.isInteger(itemIndex) ||
    itemIndex < 0 ||
    itemIndex >= MEETING_ITEMS_MAX
  )
    return null;
  return { sessionId, itemIndex };
}

/** A time exactly as `toISOString` writes it (UTC, milliseconds, `Z`), else null. */
export function isoInstant(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v ? v : null;
}

/** `{flowId, since}` exactly: a uuid and a `toISOString` time. */
export function parseFlowFailureArgs(raw: unknown): FlowFailureArgs | null {
  const o = exactly(raw, ['flowId', 'since']);
  if (!o) return null;
  const { flowId } = o;
  const since = isoInstant(o.since);
  if (typeof flowId !== 'string' || !UUID.test(flowId) || !since) return null;
  return { flowId, since };
}

export function isAgentTaskTool(name: unknown): name is AgentTaskTool {
  return (AGENT_TASK_TOOLS as readonly unknown[]).includes(name);
}

/** The tool's arguments, parsed strictly; null when the parser refuses. */
export function parseAgentTaskArgs<T extends AgentTaskTool>(
  tool: T,
  raw: unknown
): AgentTaskArgs[T] | null {
  return (
    tool === MEETING_TASK_TOOL
      ? parseMeetingTaskArgs(raw)
      : parseFlowFailureArgs(raw)
  ) as AgentTaskArgs[T] | null;
}

/** The id of the record the arguments name (the session or the flow). */
export function recordIdOf(
  tool: AgentTaskTool,
  args: AgentTaskArgs[AgentTaskTool]
): string {
  return tool === MEETING_TASK_TOOL
    ? (args as MeetingTaskArgs).sessionId
    : (args as FlowFailureArgs).flowId;
}

/**
 * The registry the two tools' guard uses: these and nothing else. A
 * tool missing here is DANGEROUS to the registry and has no handler, so
 * the router denies it.
 */
export const AGENT_TASK_TOOL_SPECS: Readonly<Record<AgentTaskTool, ToolSpec>> =
  {
    meeting_action_task: {
      risk: 'WRITE',
      displayName: "Make a meeting's action item your task",
    },
    flow_failure_task: {
      risk: 'WRITE',
      displayName: "Make a task to look at a flow's failed runs",
    },
  };

export function agentTaskRegistry(): ToolRegistry {
  return new ToolRegistry(AGENT_TASK_TOOL_SPECS);
}
