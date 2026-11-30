/**
 * The slice of the CRM's public API (docs/public-api.md) the Copilot may
 * call, as an inline OpenAPI document: READS ONLY. Nothing here writes,
 * sends a WhatsApp message or starts a broadcast, and the connection
 * allows exactly these operation ids (`READ_OPERATIONS`). The API key's
 * own scopes are the outer limit; give it only the read scopes.
 */

const id = { type: 'string', format: 'uuid' } as const;
const page = [
  {
    name: 'limit',
    in: 'query',
    schema: { type: 'integer', minimum: 1, maximum: 100 },
    description: 'Page size, at most 100.',
  },
  {
    name: 'cursor',
    in: 'query',
    schema: { type: 'string' },
    description: 'The opaque meta.next_cursor of the previous page.',
  },
] as const;
const ok = { '200': { description: 'OK' } } as const;
const pathId = (name: string, description: string) => ({
  name,
  in: 'path',
  required: true,
  schema: id,
  description,
});

export const READ_OPERATIONS = [
  'whoami',
  'listContacts',
  'getContact',
  'listConversations',
  'getConversation',
  'listMessages',
  'getSubmissionGroup',
  'getCaseStages',
  'getCaseDocuments',
] as const;

export const TAAMUL_READ_SPEC = {
  openapi: '3.0.3',
  info: {
    title: 'Taamul Connect public API (read-only slice)',
    version: '1',
  },
  paths: {
    '/api/v1/me': {
      get: {
        operationId: 'whoami',
        summary: 'The workspace and scopes of the API key.',
        responses: ok,
      },
    },
    '/api/v1/contacts': {
      get: {
        operationId: 'listContacts',
        summary: 'Contacts, newest first. Search by name or phone.',
        parameters: [
          ...page,
          { name: 'search', in: 'query', schema: { type: 'string' } },
        ],
        responses: ok,
      },
    },
    '/api/v1/contacts/{id}': {
      get: {
        operationId: 'getContact',
        summary: 'One contact.',
        parameters: [pathId('id', 'The contact id.')],
        responses: ok,
      },
    },
    '/api/v1/conversations': {
      get: {
        operationId: 'listConversations',
        summary:
          'Company WhatsApp chats, newest first, each with its contact and chat tag. Filter by status or contact.',
        parameters: [
          ...page,
          {
            name: 'status',
            in: 'query',
            schema: { type: 'string', enum: ['open', 'pending', 'closed'] },
          },
          { name: 'contact_id', in: 'query', schema: id },
        ],
        responses: ok,
      },
    },
    '/api/v1/conversations/{id}': {
      get: {
        operationId: 'getConversation',
        summary: 'One chat.',
        parameters: [pathId('id', 'The conversation id.')],
        responses: ok,
      },
    },
    '/api/v1/conversations/{id}/messages': {
      get: {
        operationId: 'listMessages',
        summary: "A chat's messages, newest first.",
        parameters: [pathId('id', 'The conversation id.'), ...page],
        responses: ok,
      },
    },
    '/api/v1/submission-groups/{submission_id}': {
      get: {
        operationId: 'getSubmissionGroup',
        summary: "A submitted case's WhatsApp group and status.",
        parameters: [
          {
            name: 'submission_id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: ok,
      },
    },
    '/api/v1/case-stages': {
      get: {
        operationId: 'getCaseStages',
        summary: "A bank's case stages, pre-submission and final stages.",
        parameters: [
          {
            name: 'bank',
            in: 'query',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: ok,
      },
    },
    '/api/v1/case-documents': {
      get: {
        operationId: 'getCaseDocuments',
        summary: 'The documents a bank requires for a product.',
        parameters: [
          {
            name: 'bank',
            in: 'query',
            required: true,
            schema: { type: 'string' },
          },
          {
            name: 'product',
            in: 'query',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: ok,
      },
    },
  },
} as const;
