// ============================================================
// API key scopes — pure, unit-testable, no I/O.
//
// Authorization for the public API is *scopes-only*: a key's
// capabilities are defined entirely by the scopes granted to it at
// creation, independent of the role of the user who minted it. (We
// still gate *key creation* at admin+, so only trusted members can
// hand out capabilities — see the management routes.)
//
// A scope is `<resource>:<action>`. Endpoints declare the single
// scope they require; `requireApiKey(request, scope)` enforces it.
// Adding a capability = one entry here + the endpoint that checks
// it. No migration needed (the DB stores scopes as a free `text[]`).
// ============================================================

export const API_SCOPES = [
  'messages:send',
  'messages:read',
  'contacts:read',
  'contacts:write',
  // Record that a customer asked not to be messaged (POST …/{id}/opt-out).
  // One way: no API clears it. Its own scope, so a key that edits
  // contacts cannot silence customers, nor the reverse.
  'contacts:opt_out',
  'conversations:read',
  // Hand a chat to a person or release it (POST …/{id}/assign).
  'conversations:assign',
  // Set or clear a chat's tag and sub-tag (PUT …/{id}/chat-tag). It
  // runs the workspace's chat_tag_set automations, which may message
  // the customer, so it is a scope of its own.
  'conversations:tag',
  'broadcasts:send',
  // List campaigns and read their delivery counts, without being able
  // to launch one (broadcasts:send also reads).
  'broadcasts:read',
  'webhooks:manage',
  // Taamul Compass (the ERP) integration — docs/compass.md. Separate
  // from `contacts:*` / `messages:send` so the key handed to Compass
  // can do exactly its job and nothing else.
  'compass_contacts:read',
  'compass_contacts:write',
  'compass_notifications:send',
  // Submission Groups (module 018a): the submission application opens
  // one WhatsApp group per submitted case and reports its status.
  'submission_groups:read',
  'submission_groups:write',
  // Pipelines, deals and tasks for the sales plugin and other clients
  // (plugins/taamul-sales). Read and change deals; read and create tasks.
  'deals:read',
  'deals:write',
  'tasks:read',
  'tasks:write',
  // The message templates a client may send (GET /api/v1/templates).
  'templates:read',
  // Phone calls: the call log, and separately the transcripts, a logged
  // read of call content (POST /api/v1/calls/{id}/transcript, 398).
  'calls:read',
  'calls:transcripts',
  // With calls:transcripts, a call analysis also carries its coaching:
  // our team member's score and advice (402). Staff data: its own scope.
  'calls:coaching',
  // The staff roster: names, roles and teams (GET /api/v1/members), so
  // a client can find a rep, their team and its leader by name.
  'members:read',
  // Bank application cases: status, outcome and missing documents,
  // read as the key's creator (only the cases they can open; no notes
  // or files). GET /api/v1/cases.
  'cases:read',
  // Customer withdrawals for Compass's sync alone (429): pull the ones a
  // coordinator submitted and report whether Compass recorded them
  // (GET /api/v1/case-withdrawals, POST /api/v1/case-withdrawals/{id}).
  // Its own scope so no other key can mark a withdrawal done.
  'case_withdrawals:sync',
  // The sales activity log (463): calls, meetings, WhatsApp exchanges
  // and emails logged on a deal or customer. Customer free text, so its
  // own scopes, apart from deals:* and contacts:*.
  'activities:read',
  'activities:write',
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

/** Human-readable descriptions, surfaced in the key-creation UI. */
export const SCOPE_DESCRIPTIONS: Record<ApiScope, string> = {
  'messages:send': 'Send WhatsApp messages',
  'messages:read': 'Read messages and their delivery status',
  'contacts:read': 'List and read contacts',
  'contacts:write': 'Create and update contacts',
  'contacts:opt_out':
    'Record that a customer asked not to be messaged (cannot undo it)',
  'conversations:read': 'List and read conversations',
  'conversations:assign': 'Assign conversations to team members',
  'conversations:tag':
    "Set a conversation's chat tag (runs your chat tag automations)",
  'broadcasts:send': 'Launch broadcast campaigns',
  'broadcasts:read': 'List broadcast campaigns and their delivery counts',
  'webhooks:manage': 'Register and manage outbound event webhooks',
  'compass_contacts:read': 'Taamul Compass: read synced customer records',
  'compass_contacts:write': 'Taamul Compass: sync customer records',
  'compass_notifications:send':
    'Taamul Compass: send status notifications (Whapi channel only)',
  'submission_groups:read': 'Submission groups: read case groups',
  'submission_groups:write':
    'Submission groups: open case groups and report submission status',
  'deals:read': 'List and read pipelines and deals',
  'deals:write': 'Change deals: stage, status, value, close date, owner',
  'tasks:read': 'List and read tasks',
  'tasks:write': 'Create, complete and change follow-up tasks',
  'templates:read': 'List message templates and whether they can be sent',
  'calls:read': 'List and read phone calls (no recordings, no call notes)',
  'calls:transcripts':
    "Read call transcripts (each read is logged against the key's creator)",
  'calls:coaching':
    "Include our agent's coaching score and advice in call analyses",
  'members:read':
    'List the team: names, roles and teams (no emails or phone numbers)',
  'cases:read':
    "Read bank application cases the key's creator can open: stage, outcome, missing documents (no notes or files)",
  'case_withdrawals:sync':
    'Taamul Compass only: read submitted customer withdrawals and report whether Compass recorded them',
  'activities:read':
    'List and read logged calls, meetings and messages on deals and contacts',
  'activities:write':
    'Log calls, meetings and messages on deals and contacts (and remove ones logged through the API)',
};

/** Type-narrow an unknown value into a valid `ApiScope`. */
export function isApiScope(value: unknown): value is ApiScope {
  return (
    typeof value === 'string' &&
    (API_SCOPES as readonly string[]).includes(value)
  );
}

/**
 * Validate and de-duplicate a caller-supplied scope list. Returns
 * the cleaned list, or `null` if any entry is not a known scope
 * (callers turn that into a 400). An empty input is valid — it
 * yields a key that authenticates but can't do anything beyond the
 * scope-free endpoints (e.g. `GET /api/v1/me`).
 */
export function normalizeScopes(input: unknown): ApiScope[] | null {
  if (!Array.isArray(input)) return null;
  const out: ApiScope[] = [];
  for (const entry of input) {
    if (!isApiScope(entry)) return null;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/**
 * True iff `granted` contains `required`. The single source of
 * truth for "is this key allowed to do X?" — both `requireApiKey`
 * and any future inline check should call this rather than poking
 * at the array directly.
 */
export function hasScope(
  granted: readonly string[],
  required: ApiScope
): boolean {
  return granted.includes(required);
}
