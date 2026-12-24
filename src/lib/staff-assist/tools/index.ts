import { ToolRegistry, type ToolSpec } from '@/lib/assist/registry';
import type { ToolHandler } from '@/lib/assist/router';
import { addContactNoteTool } from './add-contact-note';
import { ToolArgError, type ReadToolDeps } from './common';
import { getCaseStatusTool } from './get-case-status';
import { getChatSummaryTool } from './get-chat-summary';
import { getContactTool } from './get-contact';
import { listMissingDocumentsTool } from './list-missing-documents';
import { listMyTasksTool } from './list-my-tasks';
import { searchKnowledgeTool } from './search-knowledge';
import { searchNotesTool } from './search-notes';
import { searchContactsTool } from './search-contacts';

export type { ReadToolDeps } from './common';
export { STAFF_ASSIST_TOOL_DEFS, type StaffAssistToolDef } from './defs';

const pairs = (o: Record<string, unknown>) =>
  Object.entries(o).flatMap(([k, v]) =>
    v === undefined ? [] : [[k, String(v)] as const]
  );
const obj = (a: unknown) =>
  a && typeof a === 'object' ? (a as Record<string, unknown>) : {};

/**
 * The staff assistant's tools: eight READs, which run as they are, and
 * one WRITE, a customer note, which waits for the person's own Save.
 */
export const STAFF_ASSIST_TOOL_SPECS: Readonly<Record<string, ToolSpec>> = {
  search_contacts: {
    risk: 'READ',
    displayName: 'Search contacts',
    describeArgs: (a) => pairs({ query: obj(a).query }),
  },
  get_contact: {
    risk: 'READ',
    displayName: 'Look up a contact',
    describeArgs: (a) => pairs({ contact: obj(a).contactId }),
  },
  get_case_status: {
    risk: 'READ',
    displayName: 'Check a case',
    describeArgs: (a) =>
      pairs({
        contact: obj(a).contactId,
        case: obj(a).caseId,
        ref: obj(a).submissionRef,
      }),
  },
  list_missing_documents: {
    risk: 'READ',
    displayName: 'List missing documents',
    describeArgs: (a) => pairs({ case: obj(a).caseId }),
  },
  list_my_tasks: {
    risk: 'READ',
    displayName: 'List my tasks',
    describeArgs: (a) => pairs({ status: obj(a).status }),
  },
  get_chat_summary: {
    risk: 'READ',
    displayName: 'Read recent messages',
    describeArgs: (a) => pairs({ contact: obj(a).contactId }),
  },
  search_knowledge: {
    risk: 'READ',
    displayName: 'Search approved answers',
    describeArgs: (a) => pairs({ query: obj(a).query }),
  },
  search_notes: {
    risk: 'READ',
    displayName: 'Search staff notes',
    describeArgs: (a) =>
      pairs({ contact: obj(a).contactId, query: obj(a).query }),
  },
  add_contact_note: {
    risk: 'WRITE',
    displayName: 'Add a note to a customer',
    // The held arguments carry the note's fingerprint, not its text: the
    // person reads the text on the card.
    describeArgs: (a) => pairs({ contact: obj(a).contactId }),
  },
};

/** Registry for these tools; any other name is DANGEROUS (unregistered). */
export function staffAssistRegistry(): ToolRegistry {
  return new ToolRegistry(STAFF_ASSIST_TOOL_SPECS);
}

/**
 * The handlers, bound to one signed-in person and their active workspace.
 * `confirmedNote` is the text of a note the person pressed Save on: only
 * the run route has one, and without it no note is ever written.
 */
export function staffAssistHandlers(
  deps: ReadToolDeps,
  confirmedNote?: string
): Record<string, ToolHandler> {
  const all: Record<string, ToolHandler> = {
    search_contacts: searchContactsTool(deps),
    get_contact: getContactTool(deps),
    get_case_status: getCaseStatusTool(deps),
    list_missing_documents: listMissingDocumentsTool(deps),
    list_my_tasks: listMyTasksTool(deps),
    get_chat_summary: getChatSummaryTool(deps),
    search_knowledge: searchKnowledgeTool(deps),
    search_notes: searchNotesTool(deps),
    add_contact_note: addContactNoteTool(deps, confirmedNote),
  };
  return Object.fromEntries(
    Object.entries(all).map(([name, h]) => [name, safe(name, h)])
  );
}

/**
 * The model sees a ToolArgError's message and nothing else: a database
 * or network failure is logged here and becomes a plain "lookup failed",
 * so internals never reach the model.
 */
function safe(name: string, h: ToolHandler): ToolHandler {
  return async (args, ctx) => {
    try {
      return await h(args, ctx);
    } catch (err) {
      if (err instanceof ToolArgError) throw err;
      console.error(
        `[staff-assist ${name}] lookup failed:`,
        err instanceof Error ? err.message : typeof err
      );
      throw new ToolArgError('lookup failed');
    }
  };
}
