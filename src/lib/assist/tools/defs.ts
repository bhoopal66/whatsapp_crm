import type { ToolDef } from '../model/types';

/** What the model is told about the first read-only set. */
export const READ_TOOL_DEFS: ToolDef[] = [
  {
    name: 'search_contacts',
    description:
      'Find customers by name, company or phone digits. Returns up to 10 matches with an id, name and the last four phone digits. Use it to get a contact id.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Name, company or phone digits (2-100 characters).',
        },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_contact',
    description:
      'One customer: company, owner, lead source, opted-out and do-not-contact flags, the company chat status and last message time, and the number of open cases.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: {
          type: 'string',
          description: 'A contact id from search_contacts.',
        },
      },
      required: ['contactId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_case_status',
    description:
      "Where a customer's bank case stands: stage, bank, product, SLA state, missing documents, open bank query. Give exactly one of contactId, caseId or submissionRef.",
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string' },
        caseId: { type: 'string' },
        submissionRef: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
];
