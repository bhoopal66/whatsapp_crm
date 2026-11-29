/**
 * The call Assistant's tools (docs/call-transcripts.md), registered with
 * 019a's assistant safety layer exactly as the inbox and case panels'
 * are:
 *
 *   call_read         READ   the call's facts and transcript
 *   call_create_task  WRITE  a follow-up task for the caller, on the
 *                            call's customer
 *
 * Nothing here contacts a customer. Every call runs `supervised`: a
 * task is created only after the person confirmed the card. Parsers are
 * strict (exact keys, exact types), as the run route re-reads what the
 * browser sends back and the guard compares hashes.
 */
import {
  ToolRegistry,
  type AutonomyMode,
  type ToolSpec,
} from '@/lib/assist/registry';

export const CALL_ASSIST_MODE: AutonomyMode = 'supervised';

export const CALL_ASSIST_WRITE_TOOLS = ['call_create_task'] as const;
export type CallAssistWriteTool = (typeof CALL_ASSIST_WRITE_TOOLS)[number];
export type CallAssistTool = CallAssistWriteTool | 'call_read';

export interface CallReadArgs {
  callId: string;
}
export interface CallTaskArgs {
  callId: string;
  title: string;
  /** ISO 8601 with a zone, or null for no due date. */
  dueAt: string | null;
}
export type CallToolArgs = {
  call_read: CallReadArgs;
  call_create_task: CallTaskArgs;
};

/** The tasks table's own title limit. */
export const CALL_TASK_TITLE_MAX = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_ZONED =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

const isId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && v === v.trim() && v.length <= max;
const isDue = (v: unknown): v is string | null =>
  v === null ||
  (typeof v === 'string' &&
    ISO_ZONED.test(v) &&
    !Number.isNaN(new Date(v).getTime()));

function exactKeys(
  v: unknown,
  keys: readonly string[]
): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

export function parseCallToolArgs<T extends CallAssistTool>(
  tool: T,
  raw: unknown
): CallToolArgs[T] | null {
  switch (tool as CallAssistTool) {
    case 'call_read':
      return exactKeys(raw, ['callId']) && isId(raw.callId)
        ? (raw as unknown as CallToolArgs[T])
        : null;
    case 'call_create_task':
      return exactKeys(raw, ['callId', 'title', 'dueAt']) &&
        isId(raw.callId) &&
        isText(raw.title, CALL_TASK_TITLE_MAX) &&
        isDue(raw.dueAt)
        ? (raw as unknown as CallToolArgs[T])
        : null;
    default:
      return null;
  }
}

export function isCallAssistWriteTool(v: unknown): v is CallAssistWriteTool {
  return (CALL_ASSIST_WRITE_TOOLS as readonly unknown[]).includes(v);
}

export const CALL_ASSIST_TOOL_SPECS: Readonly<
  Record<CallAssistTool, ToolSpec>
> = {
  call_read: { risk: 'READ', displayName: 'Read the call and its transcript' },
  call_create_task: {
    risk: 'WRITE',
    displayName: 'Create a follow-up task',
    describeArgs: (a) => {
      const x = a as Partial<CallTaskArgs>;
      return [
        ['task', String(x.title ?? '-')],
        ['due', x.dueAt ? String(x.dueAt) : '-'],
      ];
    },
  },
};

export function callAssistRegistry(): ToolRegistry {
  return new ToolRegistry(CALL_ASSIST_TOOL_SPECS);
}
