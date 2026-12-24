/**
 * The app half of the ontology: who acts on the CRM, through which ways
 * in, with which tools, and which events it announces. `concepts.ts`
 * says what the data is; this file says how people, systems and AI
 * agents reach it, so an agent can plan in CRM words ("read the case
 * stage through case_read") instead of guessing from tables.
 *
 * Hand-written, but pinned: `system.test.ts` fails when a tool list here
 * differs from the registry it describes (the four in-app assistants,
 * the MCP server, the Copilot's operations), when an event is not in
 * `WEBHOOK_EVENTS`, a scope not in `API_SCOPES`, or a role not in
 * `ACCOUNT_ROLES`. `build.ts` checks every concept and table named here
 * and writes it all into `docs/ontology/`.
 *
 * A tool's `effect` is what it does to the CRM: `read`, or `write` for
 * anything that changes a row or sends. `risk` is copied from the
 * assistant safety registry (`lib/assist/registry.ts`) where the tool
 * has one; the MCP server and Copilot are bounded by the API key's
 * scopes instead.
 */

export type ActorKind = 'role' | 'person' | 'system';

export interface Actor {
  id: string;
  kind: ActorKind;
  name: string;
  summary: string;
}

/**
 * Staff roles first, highest to lowest (`lib/auth/roles.ts`), then who
 * else acts on the CRM. The `owner` role is shown as Superadmin.
 */
export const ACTORS: readonly Actor[] = [
  {
    id: 'owner',
    kind: 'role',
    name: 'Superadmin',
    summary:
      'Runs the workspace: members, settings, AI switches, privacy export and erase.',
  },
  {
    id: 'admin',
    kind: 'role',
    name: 'Admin',
    summary:
      'Manages members, settings and reports; owners and admins alone use Copilot.',
  },
  {
    id: 'team_leader',
    kind: 'role',
    name: 'Team leader',
    summary:
      "Sees the team view of chats and contacts and reviews new agents' work.",
  },
  {
    id: 'agent',
    kind: 'role',
    name: 'Agent',
    summary:
      'Works assigned chats, deals, tasks and cases; can use the assistants.',
  },
  {
    id: 'viewer',
    kind: 'role',
    name: 'Viewer',
    summary: 'Reads what the role ladder allows; changes nothing.',
  },
  {
    id: 'bank_guest',
    kind: 'role',
    name: 'Bank guest',
    summary:
      "A partner bank's login: team chat and deal rooms only, no account-wide data.",
  },
  {
    id: 'customer',
    kind: 'person',
    name: 'Customer',
    summary:
      'A contact who writes on WhatsApp, calls, or fills the web form; never signs in.',
  },
  {
    id: 'api_key',
    kind: 'system',
    name: 'API key',
    summary:
      'An outside system, MCP client or the Copilot, limited to its `<resource>:<action>` scopes.',
  },
  {
    id: 'ai_bot',
    kind: 'system',
    name: 'AI bot',
    summary:
      'Replies to customers from the knowledge base and hands the chat to a person.',
  },
];

export type SurfaceKind = 'channel' | 'screen' | 'api' | 'ai';

export interface Surface {
  id: string;
  kind: SurfaceKind;
  name: string;
  summary: string;
  /** Module rules, relative to the repo root. */
  docs: string[];
}

/** The ways into the CRM: channels, screens, APIs and AI callers. */
export const SURFACES: readonly Surface[] = [
  {
    id: 'whatsapp',
    kind: 'channel',
    name: 'WhatsApp gateways',
    summary:
      'Meta Cloud API, Whapi and OpenWA: chats, groups and delivery status.',
    docs: ['docs/agents/whatsapp-connection.md'],
  },
  {
    id: 'phone',
    kind: 'channel',
    name: 'Phone system',
    summary: 'Yeastar PBX: calls, recordings and transcripts.',
    docs: ['docs/agents/pbx.md'],
  },
  {
    id: 'web_form',
    kind: 'channel',
    name: 'Web form',
    summary: 'A public form that opens a contact and a chat.',
    docs: ['docs/web-form.md'],
  },
  {
    id: 'inbound_hooks',
    kind: 'api',
    name: 'Inbound hooks',
    summary: 'Compass and OpenDesk sales post signed events in.',
    docs: ['docs/agents/compass.md', 'docs/agents/opendesk.md'],
  },
  {
    id: 'dashboard',
    kind: 'screen',
    name: 'Dashboard',
    summary: 'The screens in `nav-items.ts`, guarded by role per module.',
    docs: ['docs/agents/shell-and-reports.md'],
  },
  {
    id: 'public_api',
    kind: 'api',
    name: 'Public API v1',
    summary:
      'Versioned REST under /api/v1, API keys with scopes, rate-limited.',
    docs: ['docs/public-api.md'],
  },
  {
    id: 'webhooks_out',
    kind: 'api',
    name: 'Outbound webhooks',
    summary: 'Signed events to registered endpoints, at most once.',
    docs: ['docs/agents/outbound-webhooks.md'],
  },
  {
    id: 'mcp_server',
    kind: 'ai',
    name: 'MCP server',
    summary:
      'taamul-connect-mcp: tools for outside AI agents, a thin client of v1.',
    docs: ['docs/mcp.md'],
  },
  {
    id: 'copilot',
    kind: 'ai',
    name: 'Copilot',
    summary: 'A separate agent on a read-only v1 key; owners and admins only.',
    docs: ['docs/agents/copilot.md'],
  },
  {
    id: 'staff_assistant',
    kind: 'ai',
    name: 'Staff assistant',
    summary:
      'Ctrl+K question box: reads with the caller’s own access and prepares a customer note, saved only by the person.',
    docs: ['docs/agents/staff-assistant.md'],
  },
  {
    id: 'inbox_assistant',
    kind: 'ai',
    name: 'Inbox Assistant',
    summary:
      'Chat panel: reads the chat and suggests tags, tasks, notes; every write waits for the person.',
    docs: ['docs/agents/assistant-safety.md'],
  },
  {
    id: 'case_assistant',
    kind: 'ai',
    name: 'Case Assistant',
    summary:
      'Case page panel: reads facts, moves a stage (never to a final one), adds a note.',
    docs: ['docs/agents/assistant-safety.md'],
  },
  {
    id: 'call_assistant',
    kind: 'ai',
    name: 'Call Assistant',
    summary:
      'Call transcript panel: reads the masked call, creates a follow-up task.',
    docs: ['docs/agents/assistant-safety.md'],
  },
  {
    id: 'deal_room_summary',
    kind: 'ai',
    name: 'Deal room summaries',
    summary:
      'Agent work queue: once a room manager approves, summarises the masked new group messages into the room’s Team notes.',
    docs: ['docs/agents/agent-work.md'],
  },
  {
    id: 'agent_tasks',
    kind: 'ai',
    name: 'Agent follow-up tasks',
    summary:
      'Agent work queue, rule-based (no AI): once the person approves, makes a meeting’s action item, or a flow’s failed runs, their own task.',
    docs: ['docs/agents/agent-work.md'],
  },
  {
    id: 'ai_bot',
    kind: 'ai',
    name: 'AI bot',
    summary:
      'Auto-reply on the knowledge base, with deterministic hand-off gates and a spend cap.',
    docs: ['docs/agents/ai.md'],
  },
];

export type Effect = 'read' | 'write';
export type Risk = 'READ' | 'WRITE' | 'DANGEROUS';

export interface Tool {
  /** The name the caller registers it under. */
  name: string;
  effect: Effect;
  /** From the assistant safety registry, where the caller has one. */
  risk?: Risk;
  /** Concepts it reads or changes. */
  concepts: string[];
  /** Tables it reads that no concept names. */
  tables?: string[];
}

/** Surfaces whose tools are pinned to a registry by `system.test.ts`. */
export type ToolSurface =
  | 'mcp_server'
  | 'copilot'
  | 'staff_assistant'
  | 'inbox_assistant'
  | 'case_assistant'
  | 'call_assistant'
  | 'deal_room_summary'
  | 'agent_tasks';

const r = (name: string, ...concepts: string[]): Tool => ({
  name,
  effect: 'read',
  concepts,
});
const w = (name: string, ...concepts: string[]): Tool => ({
  name,
  effect: 'write',
  concepts,
});

/** Every AI caller's tools, as its registry names them. */
export const TOOLS: Readonly<Record<ToolSurface, readonly Tool[]>> = {
  mcp_server: [
    r('whoami', 'api_key', 'workspace'),
    r('list_contacts', 'contact'),
    r('get_contact', 'contact'),
    r('list_conversations', 'conversation'),
    r('get_conversation', 'conversation'),
    r('list_messages', 'message'),
    r('list_broadcasts', 'broadcast'),
    r('get_broadcast', 'broadcast'),
    r('list_pipelines', 'pipeline', 'pipeline_stage'),
    r('list_deals', 'deal'),
    r('get_deal', 'deal'),
    r('get_deal_history', 'deal'),
    r('list_activities', 'sales_activity'),
    r('list_deal_contacts', 'deal', 'contact'),
    r('get_deal_qualification', 'deal'),
    r('list_calls', 'call'),
    r('get_call', 'call'),
    r('get_call_transcript', 'call_transcript'),
    r('get_call_analysis', 'call'),
    r('list_chat_tags', 'chat_tag'),
    r('list_members', 'member'),
    r('list_tasks', 'task'),
    r('get_task', 'task'),
    r('list_cases', 'case', 'case_document'),
    r('get_case', 'case', 'case_document'),
    r('list_templates', 'message_template'),
    w('send_message', 'message', 'conversation'),
    w('send_broadcast', 'broadcast'),
    w('create_contact', 'contact'),
    w('update_contact', 'contact'),
    w('record_opt_out', 'contact'),
    w('set_chat_tag', 'conversation', 'chat_tag'),
    w('assign_conversation', 'conversation', 'login'),
    w('create_task', 'task'),
    w('update_task', 'task'),
    w('create_deal', 'deal'),
    w('update_deal', 'deal'),
    w('log_activity', 'sales_activity'),
    w('set_deal_contact', 'deal', 'contact'),
    w('set_deal_qualification', 'deal'),
    w('remove_deal_contact', 'deal', 'contact'),
    w('delete_activity', 'sales_activity'),
  ],
  copilot: [
    r('whoami', 'api_key', 'workspace'),
    r('listContacts', 'contact'),
    r('getContact', 'contact'),
    r('listConversations', 'conversation'),
    r('getConversation', 'conversation'),
    r('listMessages', 'message'),
    r('getSubmissionGroup', 'submission_group'),
    r('getCaseStages', 'case'),
    r('getCaseDocuments', 'case_document'),
  ],
  staff_assistant: [
    { ...r('search_contacts', 'contact'), risk: 'READ' },
    { ...r('get_contact', 'contact', 'conversation'), risk: 'READ' },
    { ...r('get_case_status', 'case', 'case_document'), risk: 'READ' },
    { ...r('list_missing_documents', 'case_document'), risk: 'READ' },
    { ...r('list_my_tasks', 'task'), risk: 'READ' },
    { ...r('get_chat_summary', 'conversation', 'message'), risk: 'READ' },
    {
      ...r('search_knowledge'),
      risk: 'READ',
      tables: ['kb_entries'],
    },
    {
      ...r('search_notes', 'memory_item'),
      risk: 'READ',
      tables: ['contact_notes'],
    },
    {
      ...w('add_contact_note', 'contact'),
      risk: 'WRITE',
      tables: ['contact_notes'],
    },
  ],
  inbox_assistant: [
    { ...r('chat_read', 'conversation', 'message'), risk: 'READ' },
    { ...r('brain_search', 'brain_item'), risk: 'READ' },
    { ...w('chat_set_tag', 'conversation', 'chat_tag'), risk: 'WRITE' },
    { ...w('chat_create_task', 'task'), risk: 'WRITE' },
    { ...w('chat_assign', 'conversation', 'login'), risk: 'WRITE' },
    { ...w('chat_add_note', 'chat_note'), risk: 'WRITE' },
    { ...w('brain_remember', 'brain_item'), risk: 'WRITE' },
  ],
  case_assistant: [
    { ...r('case_read', 'case'), risk: 'READ' },
    { ...w('case_move_stage', 'case'), risk: 'WRITE' },
    { ...w('case_add_note', 'case_note'), risk: 'WRITE' },
    { ...w('case_task_create', 'case_task'), risk: 'WRITE' },
    {
      ...w('case_file_build', 'case', 'case_file'),
      risk: 'WRITE',
      tables: ['case_file_builds'],
    },
  ],
  call_assistant: [
    { ...r('call_read', 'call', 'call_transcript'), risk: 'READ' },
    { ...w('call_create_task', 'task'), risk: 'WRITE' },
  ],
  deal_room_summary: [
    {
      ...w('deal_room_summarise', 'deal_room', 'chat_message'),
      risk: 'WRITE',
      tables: ['group_messages'],
    },
  ],
  agent_tasks: [
    {
      ...w('meeting_action_task', 'notetaker_session', 'task'),
      risk: 'WRITE',
    },
    {
      ...w('flow_failure_task', 'flow', 'flow_run', 'task'),
      risk: 'WRITE',
    },
  ],
};

export interface OntologyEvent {
  name: string;
  concept: string;
  summary: string;
}

/** What the CRM announces to outside systems (`lib/webhooks/events.ts`). */
export const EVENTS: readonly OntologyEvent[] = [
  {
    name: 'message.received',
    concept: 'message',
    summary: 'An inbound WhatsApp message landed.',
  },
  {
    name: 'message.status_updated',
    concept: 'message',
    summary: 'A sent message was delivered or read.',
  },
  {
    name: 'conversation.created',
    concept: 'conversation',
    summary: 'A new chat was opened for a contact.',
  },
  {
    name: 'contact.opted_out',
    concept: 'contact',
    summary: 'A contact opted out of messages.',
  },
  {
    name: 'submission_group.ready',
    concept: 'submission_group',
    summary: 'The WhatsApp group of a submission exists.',
  },
  {
    name: 'submission_group.failed',
    concept: 'submission_group',
    summary: 'Creating that group failed; it is retried.',
  },
  {
    name: 'submission_group.ended',
    concept: 'submission_group',
    summary: 'A submission group ended.',
  },
  {
    name: 'case.lead_created',
    concept: 'case',
    summary: 'A lead (a case with no submission yet) was opened.',
  },
  {
    name: 'case.stage_changed',
    concept: 'case',
    summary: 'A case moved stage, in the CRM or from Compass.',
  },
  {
    name: 'case.file_ready',
    concept: 'case',
    summary: 'A case became File ready.',
  },
];

/** The concepts each public API scope reaches (`lib/api-keys/scopes.ts`). */
export const SCOPES: Readonly<Record<string, readonly string[]>> = {
  'messages:send': ['message'],
  'messages:read': ['message'],
  'contacts:read': ['contact'],
  'contacts:write': ['contact'],
  'contacts:opt_out': ['contact', 'consent_event'],
  'conversations:read': ['conversation'],
  'conversations:assign': ['conversation'],
  'conversations:tag': ['conversation', 'chat_tag'],
  'broadcasts:send': ['broadcast'],
  'broadcasts:read': ['broadcast'],
  'webhooks:manage': ['webhook_endpoint'],
  'compass_contacts:read': ['compass_customer'],
  'compass_contacts:write': ['compass_customer'],
  'compass_notifications:send': ['compass_customer', 'message'],
  'submission_groups:read': ['submission_group', 'case', 'case_document'],
  'submission_groups:write': ['submission_group'],
  'deals:read': ['pipeline', 'deal'],
  'deals:write': ['deal'],
  'tasks:read': ['task'],
  'tasks:write': ['task'],
  'templates:read': ['message_template'],
  'calls:read': ['call'],
  'calls:transcripts': ['call_transcript'],
  'calls:coaching': ['call'],
  'cases:read': ['case', 'case_document'],
  'members:read': ['member'],
  'case_withdrawals:sync': ['case'],
  'activities:read': ['sales_activity'],
  'activities:write': ['sales_activity'],
};
