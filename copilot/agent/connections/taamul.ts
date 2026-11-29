import { defineOpenAPIConnection } from 'eve/connections';

import { taamulBaseUrl } from '../lib/config.ts';
import { READ_OPERATIONS, TAAMUL_READ_SPEC } from '../lib/taamul-spec.ts';

/**
 * The CRM, read-only, with the workspace's API key (TAAMUL_API_KEY: give
 * it only contacts:read, conversations:read, messages:read and
 * submission_groups:read). Exactly the operations in READ_OPERATIONS; a
 * call to anything else is denied before it leaves the agent.
 */
export default defineOpenAPIConnection({
  spec: TAAMUL_READ_SPEC,
  baseUrl: taamulBaseUrl(process.env),
  description:
    "Taamul Connect CRM (read-only): contacts, company WhatsApp chats and their messages, submitted cases' groups, and each bank's case stages and required documents.",
  auth: {
    principalType: 'app',
    getToken: async () => ({ token: process.env.TAAMUL_API_KEY! }),
  },
  operations: { allow: [...READ_OPERATIONS] },
  approval: ({ toolName }) =>
    READ_OPERATIONS.some((op) => toolName === `taamul__${op}`)
      ? 'not-applicable'
      : { type: 'denied', reason: 'The Copilot is read-only.' },
});
