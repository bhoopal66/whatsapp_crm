/**
 * Agent work: the one list of agent tools. Built from the ontology's
 * `TOOLS` (`lib/ontology/system.ts`), flattened over the assistant
 * surfaces only (the staff, inbox, case and call Assistants: the tools
 * that run through the assistant safety gate). The MCP server and the
 * Copilot are clients of the public API, not agent tools here.
 *
 * A tool name not in this list is refused by every agent-work function
 * that takes one (`catalogueTool` answers null), before any database
 * call. Only `QUEUE_EXECUTABLE` executes: the case Assistant's WRITE
 * tools. docs/agents/agent-work.md.
 */
import {
  TOOLS,
  type Effect,
  type Risk,
  type ToolSurface,
} from '@/lib/ontology/system';

/** The surfaces whose tools go through the assistant safety gate. */
export const AGENT_SURFACES = [
  'staff_assistant',
  'inbox_assistant',
  'case_assistant',
  'call_assistant',
] as const satisfies readonly ToolSurface[];
export type AgentSurface = (typeof AGENT_SURFACES)[number];

/**
 * The tools an approved proposal can run: the case Assistant's WRITE
 * tools (phase 1: a stage move and a note; phase 2: an internal task;
 * phase 3a: the case's bank file). None may reach a bank guest or a
 * customer (`guest-guard.test.ts` reads their handlers' imports).
 */
export const QUEUE_EXECUTABLE = [
  'case_move_stage',
  'case_add_note',
  'case_task_create',
  'case_file_build',
] as const;
export type QueueTool = (typeof QUEUE_EXECUTABLE)[number];

export interface AgentTool {
  name: string;
  surface: AgentSurface;
  concepts: readonly string[];
  effect: Effect;
  /** The assistant registry's risk; a tool listed without one is DANGEROUS (the registry's own default). */
  risk: Risk;
  /** Can an approved proposal of this tool run (QUEUE_EXECUTABLE)? */
  queueExecutable: boolean;
}

const CATALOGUE: readonly AgentTool[] = Object.freeze(
  AGENT_SURFACES.flatMap((surface) =>
    TOOLS[surface].map((t): AgentTool =>
      Object.freeze({
        name: t.name,
        surface,
        concepts: Object.freeze([...t.concepts]),
        effect: t.effect,
        risk: t.risk ?? 'DANGEROUS',
        queueExecutable: (QUEUE_EXECUTABLE as readonly string[]).includes(
          t.name
        ),
      })
    )
  )
);

const BY_NAME: ReadonlyMap<string, AgentTool> = new Map(
  CATALOGUE.map((t) => [t.name, t])
);

/** Every agent tool, in surface order. */
export function agentCatalogue(): readonly AgentTool[] {
  return CATALOGUE;
}

/** The tool of that name, or null: an unknown name is refused. */
export function catalogueTool(name: unknown): AgentTool | null {
  return typeof name === 'string' ? (BY_NAME.get(name) ?? null) : null;
}

export function isQueueTool(name: unknown): name is QueueTool {
  return catalogueTool(name)?.queueExecutable === true;
}
