import { ToolRegistry, type ToolSpec } from '../registry';
import type { ToolHandler } from '../router';
import type { ReadToolDeps } from './common';
import { getCaseStatusTool } from './get-case-status';
import { getContactTool } from './get-contact';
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
};

/** Registry for the read-only set; anything else is DANGEROUS (unregistered). */
export function readToolRegistry(): ToolRegistry {
  return new ToolRegistry(READ_TOOL_SPECS);
}

/** The handlers, bound to one signed-in person and their active workspace. */
export function createReadToolHandlers(
  deps: ReadToolDeps
): Record<string, ToolHandler> {
  return {
    search_contacts: searchContactsTool(deps),
    get_contact: getContactTool(deps),
    get_case_status: getCaseStatusTool(deps),
  };
}
