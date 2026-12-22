import { ToolRegistry, type ToolSpec } from '../registry';
import type { ToolHandler } from '../router';
import { ToolArgError, type ReadToolDeps } from './common';
import { addContactNoteTool } from './add-contact-note';
import { getCaseStatusTool } from './get-case-status';
import { getChatSummaryTool } from './get-chat-summary';
import { getContactTool } from './get-contact';
import { listMissingDocumentsTool } from './list-missing-documents';
import { listMyTasksTool } from './list-my-tasks';
import { searchKnowledgeTool } from './search-knowledge';
import { searchNotesTool } from './search-notes';
import { searchContactsTool } from './search-contacts';

export type { ReadToolDeps } from './common';

const pairs = (o: Record<string, unknown>) =>
  Object.entries(o).flatMap(([k, v]) =>
    v === undefined ? [] : [[k, String(v)] as const]
  );
const obj = (a: unknown) =>
  a && typeof a === 'object' ? (a as Record<string, unknown>) : {};

/** The first read-only set. All READ: never needs a human confirmation. */
export const READ_TOOL_SPECS: Readonly<Record<string, ToolSpec>> = {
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
};

/** The one write tool. WRITE: confirmed by a person in supervised mode. */
export const WRITE_TOOL_SPECS: Readonly<Record<string, ToolSpec>> = {
  add_contact_note: {
    risk: 'WRITE',
    displayName: 'Add a note to a contact',
    describeArgs: (a) =>
      pairs({ contact: obj(a).contactId, note: obj(a).note }),
  },
};

/** The assistant's registry: reads plus the write tool; anything else is DANGEROUS. */
export function assistantToolRegistry(): ToolRegistry {
  return new ToolRegistry({ ...READ_TOOL_SPECS, ...WRITE_TOOL_SPECS });
}

/** Registry for the read-only set; anything else is DANGEROUS (unregistered). */
export function readToolRegistry(): ToolRegistry {
  return new ToolRegistry(READ_TOOL_SPECS);
}

/** The handlers, bound to one signed-in person and their active workspace. */
export function createReadToolHandlers(
  deps: ReadToolDeps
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
      console.error(`[assist ${name}] lookup failed:`, err);
      throw new ToolArgError('lookup failed');
    }
  };
}

/** Reads plus the write tool, bound to one signed-in person. */
export function createAssistantToolHandlers(
  deps: ReadToolDeps
): Record<string, ToolHandler> {
  return {
    ...createReadToolHandlers(deps),
    add_contact_note: safe('add_contact_note', addContactNoteTool(deps)),
  };
}
