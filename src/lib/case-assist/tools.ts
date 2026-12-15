/**
 * The case page Assistant's tools, registered with 019a's assistant
 * safety layer (`lib/assist/*`, migration 120) exactly as the inbox
 * panel's are (`lib/chat-assist/tools.ts`):
 *
 *   case_read        READ   the case's facts, as the caller may read them
 *   case_move_stage  WRITE  to a stage that is not final, from the stage
 *                           the person saw (409 when it moved meanwhile)
 *   case_add_note    WRITE  an internal case note (never to the customer)
 *   case_task_create WRITE  an internal case task with its own title and an
 *                           optional due date (never to the customer;
 *                           the agent work queue's case agents propose it)
 *   case_file_build  WRITE  the case's bank file (182's one PDF), built as
 *                           the person; never sent anywhere (the agent
 *                           work queue's bank_pack agent proposes it)
 *
 * Nothing here sends to a customer: "Request missing documents" messages
 * the customer in the case's group, so it stays the person's own button.
 * A final stage (`FINAL_STAGES`: Funded, Unfunded, Declined, Withdrawn,
 * Closed) closes the case and its WhatsApp group, so the Assistant never
 * proposes one. Approved is an ordinary open stage since 423 (only
 * Funded / Unfunded close an approval); whether a case is closed is its
 * `closedAt`, never its stage. Every call runs `supervised`: a WRITE
 * waits for the person's Confirm.
 *
 * The parsers are strict (exact keys, exact types): the run route
 * re-reads what the browser sends back, and the guard compares its hash
 * with the one the person confirmed.
 */
import {
  ToolRegistry,
  type AutonomyMode,
  type ToolSpec,
} from '@/lib/assist/registry';
import { isFinalStage } from '@/lib/cases/case-page';

export const CASE_ASSIST_MODE: AutonomyMode = 'supervised';

export const CASE_ASSIST_READ_TOOL = 'case_read';
export const CASE_ASSIST_WRITE_TOOLS = [
  'case_move_stage',
  'case_add_note',
  'case_task_create',
  'case_file_build',
] as const;
export type CaseAssistWriteTool = (typeof CASE_ASSIST_WRITE_TOOLS)[number];
export type CaseAssistTool = CaseAssistWriteTool | typeof CASE_ASSIST_READ_TOOL;

export interface CaseReadArgs {
  caseId: string;
}
export interface MoveStageArgs {
  caseId: string;
  /** The stage the case was in when the move was proposed. */
  from: string;
  to: string;
}
export interface CaseNoteArgs {
  caseId: string;
  body: string;
}
export interface CaseTaskArgs {
  caseId: string;
  title: string;
  /** ISO 8601 in UTC, exactly as `Date#toISOString` writes it. */
  dueAt?: string;
}

export interface CaseFileBuildArgs {
  caseId: string;
}

export type CaseToolArgs = {
  case_read: CaseReadArgs;
  case_move_stage: MoveStageArgs;
  case_add_note: CaseNoteArgs;
  case_task_create: CaseTaskArgs;
  case_file_build: CaseFileBuildArgs;
};

/** A note the Assistant proposes: far shorter than a person's (10000). */
export const CASE_ASSIST_NOTE_MAX = 1_000;
/** Stage names are short labels; anything longer is not one. */
export const CASE_STAGE_MAX = 80;
/** A task title (431's case_task_create_titled takes 1-120 characters). */
export const CASE_TASK_TITLE_MAX = 120;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isId = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && v === v.trim() && v.length <= max;

/**
 * One line: 431 refuses a control character in a task title
 * ([[:cntrl:]], which in a UTF-8 database also matches the line and
 * paragraph separators U+2028 and U+2029).
 */
const oneLine = (v: string) => !/[\p{Cc}\u2028\u2029]/u.test(v);

/** A UTC time exactly as toISOString writes it, so the hash is stable. */
const isIsoTime = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString() === v;
};

function exactKeys(
  v: unknown,
  keys: readonly string[]
): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

/**
 * The arguments of `tool`, if `raw` is exactly that tool's shape; else
 * null. A move to a final stage, or to the stage it is in, is never a
 * valid argument.
 */
export function parseCaseToolArgs<T extends CaseAssistTool>(
  tool: T,
  raw: unknown
): CaseToolArgs[T] | null {
  switch (tool as CaseAssistTool) {
    case 'case_read':
    case 'case_file_build':
      return exactKeys(raw, ['caseId']) && isId(raw.caseId)
        ? (raw as unknown as CaseToolArgs[T])
        : null;
    case 'case_move_stage':
      return exactKeys(raw, ['caseId', 'from', 'to']) &&
        isId(raw.caseId) &&
        isText(raw.from, CASE_STAGE_MAX) &&
        isText(raw.to, CASE_STAGE_MAX) &&
        raw.from !== raw.to &&
        !isFinalStage(raw.to)
        ? (raw as unknown as CaseToolArgs[T])
        : null;
    case 'case_add_note':
      return exactKeys(raw, ['caseId', 'body']) &&
        isId(raw.caseId) &&
        isText(raw.body, CASE_ASSIST_NOTE_MAX)
        ? (raw as unknown as CaseToolArgs[T])
        : null;
    case 'case_task_create':
      return (exactKeys(raw, ['caseId', 'title']) ||
        (exactKeys(raw, ['caseId', 'title', 'dueAt']) &&
          isIsoTime(raw.dueAt))) &&
        isId(raw.caseId) &&
        isText(raw.title, CASE_TASK_TITLE_MAX) &&
        oneLine(raw.title)
        ? (raw as unknown as CaseToolArgs[T])
        : null;
    default:
      return null;
  }
}

export function isCaseAssistWriteTool(v: unknown): v is CaseAssistWriteTool {
  return (CASE_ASSIST_WRITE_TOOLS as readonly unknown[]).includes(v);
}

const field = (label: string, v: unknown): readonly [string, string] => [
  label,
  v === null || v === undefined ? '-' : String(v),
];

/**
 * The registry the case Assistant's guard uses: these tools and nothing
 * else. A tool missing here is DANGEROUS to the registry and has no
 * handler, so the router denies it.
 */
export const CASE_ASSIST_TOOL_SPECS: Readonly<
  Record<CaseAssistTool, ToolSpec>
> = {
  case_read: { risk: 'READ', displayName: 'Read the case' },
  case_move_stage: {
    risk: 'WRITE',
    displayName: 'Move the case to another stage',
    describeArgs: (a) => {
      const x = a as Partial<MoveStageArgs>;
      return [field('from', x.from), field('to', x.to)];
    },
  },
  case_add_note: {
    risk: 'WRITE',
    displayName: 'Add an internal case note',
    describeArgs: (a) => [field('note', (a as Partial<CaseNoteArgs>).body)],
  },
  case_task_create: {
    risk: 'WRITE',
    displayName: 'Create an internal case task',
    describeArgs: (a) => {
      const x = a as Partial<CaseTaskArgs>;
      return [field('title', x.title), field('due', x.dueAt)];
    },
  },
  case_file_build: {
    risk: 'WRITE',
    displayName: 'Build the case file',
  },
};

export function caseAssistRegistry(): ToolRegistry {
  return new ToolRegistry(CASE_ASSIST_TOOL_SPECS);
}
