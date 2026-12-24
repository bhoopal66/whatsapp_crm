/**
 * The CRM's ontology: the business concepts, the areas they live in and
 * how they connect, laid over the tables the migrations create.
 *
 * This file is the hand-written half. The other half is read from
 * `supabase/migrations` by `extract.ts` (columns and foreign keys), and
 * `build.ts` joins the two into `docs/ontology/ontology.json` and
 * `docs/ontology/README.md`. `ontology.test.ts` fails when a concept
 * names a table or column the migrations do not have, when a table
 * belongs to no area, or when the committed files are out of date
 * (regenerate with `npm run ontology`).
 *
 * Wording follows the product: the `owner` role is shown as Superadmin,
 * a "channel" in the inbox is a WhatsApp number (`whatsapp_config`) and
 * in team chat a `chat_channels` row.
 */

export type DomainId =
  | 'tenancy'
  | 'customers'
  | 'channels'
  | 'inbox'
  | 'sales'
  | 'cases'
  | 'desk'
  | 'documents'
  | 'groups'
  | 'team_chat'
  | 'calls'
  | 'work'
  | 'automation'
  | 'ai'
  | 'knowledge'
  | 'hr'
  | 'integrations'
  | 'privacy'
  | 'quality'
  | 'platform';

export interface Domain {
  id: DomainId;
  label: string;
  summary: string;
  /** Module rules, relative to the repo root. */
  docs: string[];
  /**
   * Tables in this area: an exact name, or a prefix ending in `*`.
   * `domainOf` tries every exact name first, then prefixes in order.
   */
  tables: string[];
}

export const DOMAINS: readonly Domain[] = [
  {
    id: 'tenancy',
    label: 'Workspaces, people and teams',
    summary:
      'A workspace (account) owns every row. A person signs in once and holds one member profile per workspace, with a role, a department and team memberships.',
    docs: [
      'docs/agents/workspaces.md',
      'docs/agents/auth-roles.md',
      'docs/agents/departments.md',
    ],
    tables: [
      'accounts',
      'profiles',
      'account_invitations',
      'account_departments',
      'teams',
      'team_members',
      'member_last_teams',
      'member_presence',
      'member_whatsapp_numbers',
      'login_email_permits',
      'workspace_audit',
    ],
  },
  {
    id: 'customers',
    label: 'Customers',
    summary:
      'A contact is a customer or lead, found by phone number. Tags, custom fields, notes, consent and suppression hang off it.',
    docs: ['docs/agents/contact-search.md', 'docs/web-form.md'],
    tables: [
      'contacts',
      'contact_*',
      'tags',
      'custom_fields',
      'web_lead_forms',
    ],
  },
  {
    id: 'channels',
    label: 'WhatsApp numbers',
    summary:
      'The WhatsApp numbers the workspace sends and receives on (Meta Cloud API, Whapi, OpenWA, personal numbers), who may use each, the sending protections and costs around them, and the durable queue of inbound WhatsApp events.',
    docs: ['docs/agents/whatsapp-connection.md', 'docs/meta-cloud-api.md'],
    tables: [
      'whatsapp_config',
      'whatsapp_channel_*',
      'whatsapp_routes',
      'whatsapp_reconnect_reminders',
      'whatsapp_outages',
      'whatsapp_market_prefix',
      'whatsapp_message_costs',
      'whatsapp_rate_card',
      'meta_*',
      'send_protection_*',
      'personal_history_import*',
      'webhook_inbox*',
    ],
  },
  {
    id: 'inbox',
    label: 'Inbox and chats',
    summary:
      'A conversation is one customer on one WhatsApp number; messages flow through it. Chat tags, assignment, response times, notes and shares organise the inbox.',
    docs: [
      'docs/agents/chat-tags.md',
      'docs/agents/coordinators.md',
      'docs/agents/team-activity.md',
      'docs/agents/release-2026-11-22.md',
      'docs/agents/wa-history.md',
    ],
    tables: [
      'conversations',
      'conversation_events',
      'conversation_notes',
      'conversation_coordinator_shares',
      'messages',
      'message_reactions',
      'message_translations',
      'message_templates',
      'quick_replies',
      'chat_tags',
      'chat_tag_history*',
      'assignment_*',
      'response_*',
      'notifications',
      'team_activity_*',
      'voice_note_*',
      'compose_check_events',
      'saved_views',
      'recycle_settings',
      'wa_history_*',
    ],
  },
  {
    id: 'sales',
    label: 'Sales pipeline and campaigns',
    summary:
      'Deals move through pipeline stages; a stage can follow a chat tag. Broadcasts send approved templates to an audience; conversion chance scores a chat.',
    docs: [
      'docs/agents/pipelines.md',
      'docs/agents/conversion-chance.md',
      'docs/funnel-report.md',
    ],
    tables: [
      'pipelines',
      'pipeline_stages',
      'deals',
      'deal_history',
      'sales_activities',
      'deal_contacts',
      'deal_qualification',
      'broadcast*',
      'conversation_conversion_scores',
      'conversion_settings',
    ],
  },
  {
    id: 'cases',
    label: 'Bank cases',
    summary:
      'A case is one financing application to one bank, opened from a submission group or as a lead. It moves through stages to an outcome, with tasks, documents, notes and SLA timers. Coordinators file cases with banks; banks have their own workspaces.',
    docs: [
      'docs/agents/cases.md',
      'docs/agents/submission-groups.md',
      'docs/agents/coordinators.md',
      'docs/case-csat.md',
    ],
    tables: [
      'cases',
      'case_*',
      'submission_group*',
      'submission_status_log',
      'coordinator_*',
      'bank_workspaces',
      'bank_ws_*',
    ],
  },
  {
    id: 'desk',
    label: 'Case desk',
    summary:
      'Staff upload documents for bank cases. A company (desk customer, keyed by trade licence) gets an application number; uploads arrive as intake items, are judged and sorted, and are filed into cases.',
    docs: ['docs/agents/case-desk.md'],
    tables: ['desk_*', 'intake_*'],
  },
  {
    id: 'documents',
    label: 'Customer documents',
    summary:
      'Files a customer sends (in chat or a submission group) are kept per contact in folders, read for text and fields, and can be filed to a case.',
    docs: ['docs/agents/customer-documents.md', 'docs/agents/doc-reading.md'],
    tables: ['customer_doc*', 'doc_reading_settings'],
  },
  {
    id: 'groups',
    label: 'WhatsApp groups and deal rooms',
    summary:
      'Work groups are WhatsApp groups on a company or personal number. A deal room is a Meta WhatsApp group for one contact and deal, which bank guests may join. Group traffic never enters messages.',
    docs: ['docs/agents/whatsapp-groups.md', 'docs/agents/deal-rooms.md'],
    tables: [
      'whatsapp_group*',
      'wa_group_creates',
      'personal_group_import*',
      'deal_room*',
      'deal_files',
      'group_message*',
      'participant_consents',
      'bank_guest_policies',
    ],
  },
  {
    id: 'team_chat',
    label: 'Team chat',
    summary:
      'Internal channels, DMs and threads between staff. A chat, call or imported history can be shared into team chat as a card.',
    docs: ['docs/agents/team-chat.md', 'docs/internal-chat.md'],
    tables: [
      'chat_*',
      'internal_message*',
      'message_attachments',
      'message_mentions*',
      'message_pins',
      'saved_messages',
      'shared_*',
    ],
  },
  {
    id: 'calls',
    label: 'Phone system',
    summary:
      'Calls through the Yeastar PBX, matched to contacts, chats and deals, with recordings, transcripts, AI analysis and agent reviews.',
    docs: [
      'docs/agents/pbx.md',
      'docs/agents/agent-reviews.md',
      'docs/agents/call-trial.md',
      'docs/yeastar.md',
    ],
    tables: ['calls', 'call_*', 'pbx_*', 'agent_call_review*', 'agent_reviews'],
  },
  {
    id: 'work',
    label: 'Tasks, calendar and meetings',
    summary:
      'Tasks for people and system writers, calendar events, video meetings, the meeting note taker and web push.',
    docs: [
      'docs/agents/tasks.md',
      'docs/agents/calendar-push.md',
      'docs/agents/meetings.md',
      'docs/agents/notetaker.md',
    ],
    tables: [
      'tasks',
      'message_reminder_suggestions',
      'calendar_*',
      'meeting*',
      'notetaker_*',
      'push_*',
    ],
  },
  {
    id: 'automation',
    label: 'Automations, flows and journeys',
    summary:
      'Automations react to events; flows are chat bots that run per conversation; the journey bot runs a workflow file per customer; staff alerts message staff.',
    docs: [
      'docs/agents/flows-automations.md',
      'docs/agents/journey-bot.md',
      'docs/agents/staff-alerts.md',
    ],
    tables: [
      'automation*',
      'flow*',
      'journey_*',
      'callback_requests',
      'staff_alert_*',
      'morning_brief*',
    ],
  },
  {
    id: 'ai',
    label: 'AI agent and assistants',
    summary:
      'The AI reply agent and its knowledge base, the supervised assistants, insights and the TypeSafe policy layer.',
    docs: [
      'docs/agents/ai.md',
      'docs/agents/assistant-safety.md',
      'docs/agents/smart-insights.md',
      'docs/agents/typesafe.md',
      'docs/agents/agent-work.md',
    ],
    tables: [
      'agent_tool_trust',
      'agent_proposals',
      'agent_settings',
      'ai_configs',
      'ai_insight_settings',
      'ai_knowledge_*',
      'ai_reply_events',
      'ai_usage_log',
      'kb_*',
      'assist_*',
      'inbox_assistant_settings',
      'conversation_insight_events',
      'ts_*',
    ],
  },
  {
    id: 'knowledge',
    label: 'Memory, vault and second brain',
    summary:
      'Redacted staff memory per customer or case, an encrypted vault for sensitive numbers, and the second brain of case notes and summaries.',
    docs: [
      'docs/agents/memory-vault.md',
      'docs/agents/second-brain.md',
      'docs/agents/brain-sync.md',
    ],
    tables: ['memory_*', 'vault_*', 'brain_*'],
  },
  {
    id: 'hr',
    label: 'HR',
    summary:
      'HR chats sorted into recruiter or department inboxes, with stages, rules, automated messages and AI drafts. HR grants no new visibility.',
    docs: ['docs/agents/hr-workflows.md'],
    tables: ['hr_*'],
  },
  {
    id: 'integrations',
    label: 'API and integrations',
    summary:
      'Public API keys and their idempotency keys, outbound webhooks, Taamul Compass (ERP) and the OpenDesk sales app.',
    docs: [
      'docs/public-api.md',
      'docs/agents/outbound-webhooks.md',
      'docs/agents/compass.md',
      'docs/agents/opendesk.md',
    ],
    tables: [
      'api_keys',
      'v1_message_keys',
      'webhook_endpoints',
      'webhook_event_outbox',
      'webhook_outbox_turns',
      'compass_*',
      'taamul_sales_*',
    ],
  },
  {
    id: 'privacy',
    label: 'Privacy and security',
    summary:
      'PDPL requests, retention and legal holds, the AI transfer log, and the edge guards on webhooks and logins.',
    docs: ['docs/agents/privacy.md', 'docs/agents/edge-security.md'],
    tables: ['privacy_*', 'ai_transfer_*', 'edge_*'],
  },
  {
    id: 'quality',
    label: 'Change checks',
    summary:
      'Rule checks on changes people make (case stages, filed documents). A failed check is a finding; the maker and the checker are told at once. Each check can be switched off per workspace.',
    docs: ['docs/agents/change-checks.md', 'docs/change-checks.md'],
    tables: ['change_check_*'],
  },
  {
    id: 'platform',
    label: 'Platform',
    summary: 'Report access and the migration ledger.',
    docs: ['docs/agents/shell-and-reports.md'],
    tables: ['report_access', 'migration_ledger'],
  },
];

/** The area a table belongs to, or undefined when none claims it. */
export function domainOf(table: string): DomainId | undefined {
  for (const d of DOMAINS) if (d.tables.includes(table)) return d.id;
  for (const d of DOMAINS) {
    for (const p of d.tables) {
      if (p.endsWith('*') && table.startsWith(p.slice(0, -1))) return d.id;
    }
  }
  return undefined;
}

export interface Concept {
  /** Stable id, snake_case. */
  id: string;
  name: string;
  /** Catalogue key in `messages/*.json` for the name the UI shows. */
  labelKey?: string;
  /**
   * Other words people use for it, so an assistant can map a question
   * ("which loan applications are stuck?") to the concept.
   */
  synonyms?: string[];
  domain: DomainId;
  definition: string;
  /** Main table (`schema.table` outside public). */
  table: string;
  /** Columns that carry the meaning; all must exist on `table`. */
  attributes: string[];
  /** Who may see it: the SQL rule and its TS mirror, in words. */
  access?: string;
}

export const CONCEPTS: readonly Concept[] = [
  // Workspaces, people and teams
  {
    id: 'workspace',
    name: 'Workspace',
    synonyms: ['account', 'tenant', 'company'],
    labelKey: 'Settings.categories.workspace',
    domain: 'tenancy',
    definition:
      'A tenant: one company using the CRM. Every row belongs to exactly one workspace through account_id, and row-level security enforces it.',
    table: 'accounts',
    attributes: ['name', 'short_name', 'default_currency', 'archived_at'],
    access: 'Members of the workspace, through their active profile.',
  },
  {
    id: 'login',
    name: 'Login',
    domain: 'tenancy',
    definition:
      'A person who can sign in (Supabase auth user). No self-service signup: admins provision logins. Most tables name a person by this id (user_id, created_by, most assigned_to columns; deals.assigned_to is a profiles.id instead).',
    table: 'auth.users',
    attributes: [],
  },
  {
    id: 'member',
    name: 'Member',
    synonyms: ['user', 'staff member', 'agent', 'profile'],
    labelKey: 'Chat.rooms.members.role.person',
    domain: 'tenancy',
    definition:
      'A login’s profile in one workspace: role, department, bank (for a bank guest) and whether it is the active workspace. One per login per workspace, at most one active.',
    table: 'profiles',
    attributes: [
      'full_name',
      'email',
      'account_role',
      'department',
      'bank_code',
      'is_active',
      'deactivated_at',
      'preferred_language',
    ],
    access:
      'Role ladder Superadmin (owner) > admin > team leader > agent > viewer > bank guest, in lib/auth/roles.ts and is_account_member.',
  },
  {
    id: 'team',
    name: 'Team',
    labelKey: 'Sidebar.groups.team',
    domain: 'tenancy',
    definition:
      'A group of agents with one team leader. A leader sees what the team’s members own.',
    table: 'teams',
    attributes: ['name', 'leader_user_id'],
  },
  {
    id: 'department',
    name: 'Department',
    labelKey: 'Settings.createMember.departmentLabel',
    domain: 'tenancy',
    definition:
      'Sales (default), HR, IT or accounts. A department can have its own inbox and can be kept out of the sales areas; the setting is per workspace.',
    table: 'account_departments',
    attributes: ['department', 'own_inbox', 'restricted'],
  },

  // Customers
  {
    id: 'contact',
    name: 'Contact',
    synonyms: ['customer', 'lead', 'client'],
    labelKey: 'Pipelines.form.contact',
    domain: 'customers',
    definition:
      'A customer or lead, identified by a normalised phone number. The hub most other records point at.',
    table: 'contacts',
    attributes: [
      'name',
      'phone_normalized',
      'email',
      'company',
      'lead_source',
      'opted_out_at',
      'marketing_opt_in_at',
      'do_not_contact_at',
    ],
    access:
      'can_view_contact (SQL) and lib/auth/conversation-visibility.ts: admins all; the contact’s creator; anyone who owns or is assigned one of its chats; the owner of the personal number a chat runs on; and the team leader of any of those. A coordinator share adds read-only access through a separate contacts policy, not can_view_contact, so it does not open calls, tasks, deal rooms or memory.',
  },
  {
    id: 'tag',
    name: 'Contact tag',
    labelKey: 'Flows.builder.form.tagLabel',
    domain: 'customers',
    definition: 'A label on contacts (many to many through contact_tags).',
    table: 'tags',
    attributes: ['name', 'color'],
  },
  {
    id: 'custom_field',
    name: 'Custom field',
    labelKey: 'Broadcasts.wizard.selectAudience.method.customField',
    domain: 'customers',
    definition:
      'A workspace-defined field; each contact’s value is a contact_custom_values row.',
    table: 'custom_fields',
    attributes: ['field_name', 'field_type', 'field_options'],
  },
  {
    id: 'consent_event',
    name: 'Consent event',
    domain: 'customers',
    definition:
      'A recorded consent decision, kept as proof so it is honoured: marketing opt-in or its withdrawal, opt-out, resubscribe, do-not-contact set or cleared, or a restore when a contact takes back its number.',
    table: 'contact_consent_events',
    attributes: ['kind', 'source', 'at'],
  },

  // WhatsApp numbers
  {
    id: 'whatsapp_number',
    name: 'WhatsApp number',
    synonyms: ['channel', 'line', 'sender number'],
    labelKey: 'Settings.whatsapp.channelPhone',
    domain: 'channels',
    definition:
      'A WhatsApp number the workspace connects (Meta Cloud API, Whapi, OpenWA or a member’s personal number). Called a channel in the inbox code. One may be kept for the automatic messages to staff alone (automation_only).',
    table: 'whatsapp_config',
    attributes: [
      'label',
      'provider',
      'status',
      'is_primary',
      'is_personal',
      'automation_only',
      'access_restricted',
    ],
  },

  // Inbox
  {
    id: 'conversation',
    name: 'Conversation',
    synonyms: ['chat', 'WhatsApp chat', 'thread'],
    labelKey: 'CasePage.tabs.conversation',
    domain: 'inbox',
    definition:
      'One customer’s chat on one WhatsApp number: status, assignee, chat tag, AI state and insights. Personal-number chats carry personal_owner_id.',
    table: 'conversations',
    attributes: [
      'status',
      'assigned_agent_id',
      'chat_tag_id',
      'chat_sub_tag_id',
      'last_message_at',
      'customer_waiting_since',
      'personal_owner_id',
      'inbox_department',
    ],
    access:
      'can_view_conversation / can_view_personal_chat, restated set-based in conversations_select (217); coordinator shares add read access.',
  },
  {
    id: 'message',
    name: 'Message',
    domain: 'inbox',
    definition:
      'One WhatsApp message in a conversation, inbound or outbound, from the customer, an agent, the AI or a bot. Idempotent on the provider message id.',
    table: 'messages',
    attributes: [
      'sender_type',
      'content_type',
      'content_text',
      'media_url',
      'status',
      'ai_generated',
      'provider',
    ],
    access: 'Follows its conversation (messages_select).',
  },
  {
    id: 'chat_tag',
    name: 'Chat tag',
    synonyms: ['chat status', 'label'],
    labelKey: 'Inbox.conversationList.chatTag',
    domain: 'inbox',
    definition:
      'The main status label of a chat, with optional sub-tags (parent_id). A pipeline stage can follow a chat tag.',
    table: 'chat_tags',
    attributes: ['name', 'parent_id', 'position', 'color'],
  },
  {
    id: 'message_template',
    name: 'Message template',
    synonyms: ['template', 'HSM'],
    labelKey: 'Inbox.bubble.template',
    domain: 'inbox',
    definition:
      'A Meta-approved WhatsApp template, required outside the customer’s 24-hour window and for broadcasts.',
    table: 'message_templates',
    attributes: ['name', 'category', 'language', 'status', 'body_text'],
  },
  {
    id: 'chat_note',
    name: 'Chat note',
    domain: 'inbox',
    definition:
      'A team note inside a chat, seen by staff only. Never enters messages.',
    table: 'conversation_notes',
    attributes: ['body', 'mention_ids', 'author_id'],
  },
  {
    id: 'coordinator_share',
    name: 'Coordinator share',
    domain: 'inbox',
    definition:
      'A chat shared with a coordinator for one bank, giving read access (and replies on the chat’s own number) while the share is open.',
    table: 'conversation_coordinator_shares',
    attributes: ['coordinator_user_id', 'bank_code', 'revoked_at'],
  },

  // Sales
  {
    id: 'pipeline',
    name: 'Pipeline',
    labelKey: 'Automations.builder.pipelines.pipelineLabel',
    domain: 'sales',
    definition: 'An ordered set of stages deals move through.',
    table: 'pipelines',
    attributes: ['name'],
  },
  {
    id: 'pipeline_stage',
    name: 'Pipeline stage',
    synonyms: ['stage'],
    labelKey: 'Pipelines.form.stage',
    domain: 'sales',
    definition:
      'A step in a pipeline. Linked to a chat tag, a chat arriving at that tag opens or moves a deal here.',
    table: 'pipeline_stages',
    attributes: ['name', 'position', 'auto_chat_tag_id', 'win_probability'],
  },
  {
    id: 'deal',
    name: 'Deal',
    synonyms: ['opportunity', 'lead'],
    labelKey: 'Chat.rooms.create.deal',
    domain: 'sales',
    definition:
      'A sales opportunity for a contact, in one pipeline stage, with a value and an owner (assignee, else creator).',
    table: 'deals',
    attributes: [
      'title',
      'value',
      'currency',
      'status',
      'assigned_to',
      'stage_entered_at',
      'expected_close_date',
      'closed_at',
      'forecast_category',
    ],
    access: 'can_view_deal: follows the deal’s owner, not its contact.',
  },
  {
    id: 'sales_activity',
    name: 'Activity',
    synonyms: ['logged call', 'logged meeting', 'activity log'],
    labelKey: 'Pipelines.activity.title',
    domain: 'sales',
    definition:
      'A call, meeting, WhatsApp exchange or email that already happened, logged on a deal or a customer with a title and a short summary. Never edited.',
    table: 'sales_activities',
    attributes: ['kind', 'occurred_at', 'title', 'summary', 'created_by'],
    access:
      'Follows its deal (with no deal, its customer); agents and up log, the author or an admin deletes.',
  },
  {
    id: 'broadcast',
    name: 'Broadcast',
    synonyms: ['campaign', 'bulk message'],
    labelKey: 'ContactsTable.source.broadcast',
    domain: 'sales',
    definition:
      'A template message sent to an audience of contacts, with per-recipient delivery and an optional follow-up flow.',
    table: 'broadcasts',
    attributes: [
      'name',
      'template_name',
      'audience_filter',
      'scheduled_at',
      'status',
      'sent_count',
      'replied_count',
    ],
  },

  // Cases
  {
    id: 'bank',
    name: 'Bank',
    synonyms: ['lender', 'partner bank'],
    labelKey: 'Header.bank',
    domain: 'cases',
    definition:
      'A partner bank cases are filed with, keyed by a short code per workspace: every bank_code column joins on (account_id, code). Has its own stages, contacts and workspace.',
    table: 'case_banks',
    attributes: ['code', 'name'],
  },
  {
    id: 'submission_group',
    name: 'Submission group',
    synonyms: ['submission', 'application group'],
    labelKey: 'Sidebar.submissionGroups',
    domain: 'cases',
    definition:
      'A WhatsApp group opened per submitted application by the submission app, with the customer and coordinators. Ends at a final status (Funded, Unfunded, Declined, Withdrawn or Closed).',
    table: 'submission_groups',
    attributes: [
      'submission_ref',
      'status',
      'submission_status',
      'approved_at',
      'ended_at',
      'wa_group_id',
    ],
    access: 'sg_rule_can_read and lib/submission-groups/rules.ts.',
  },
  {
    id: 'case',
    name: 'Case',
    synonyms: [
      'application',
      'loan application',
      'financing application',
      'bank file',
    ],
    labelKey: 'Compass.submissions.table.case',
    domain: 'cases',
    definition:
      'One financing application to one bank for one contact: product, amount, stage, outcome, agent and coordinator. Opened from a submission group or as a lead.',
    table: 'cases',
    attributes: [
      'case_number',
      'bank_code',
      'product',
      'amount',
      'stage',
      'outcome',
      'priority',
      'agent_id',
      'coordinator_id',
      'lead_source',
      'opened_at',
      'closed_at',
    ],
    access:
      'case_role / case_can_*: Superadmin, admin, the agent’s team leader, the named coordinator and the named agent. Checked against the active workspace first.',
  },
  {
    id: 'case_task',
    name: 'Case task',
    domain: 'cases',
    definition: 'A checklist item on a case, from a template or added by hand.',
    table: 'case_tasks',
    attributes: ['title', 'owner_id', 'due_at', 'status', 'template_key'],
  },
  {
    id: 'case_document',
    name: 'Case document',
    domain: 'cases',
    definition:
      'A required document slot on a case (doc_key) and its status; the files filed to it are case document files.',
    table: 'case_documents',
    attributes: ['doc_key', 'status'],
  },
  {
    id: 'case_file',
    name: 'Case file',
    synonyms: ['filed document'],
    domain: 'cases',
    definition:
      'A versioned file filed to a case for one document slot, classified and checked, usually from a customer document.',
    table: 'case_document_files',
    attributes: ['doc_key', 'version', 'status', 'expires_on', 'pages'],
  },
  {
    id: 'case_note',
    name: 'Case note',
    domain: 'cases',
    definition: 'A staff note on a case, with mentions.',
    table: 'case_notes',
    attributes: ['body', 'author_id'],
  },
  {
    id: 'sla_timer',
    name: 'SLA timer',
    domain: 'cases',
    definition:
      'A running clock on a case stage, set by SQL triggers on stage changes and documents received.',
    table: 'case_sla_timers',
    attributes: ['timer', 'stage', 'due_at', 'state'],
  },
  {
    id: 'coordinator',
    name: 'Coordinator',
    synonyms: ['bank coordinator', 'processor'],
    labelKey: 'SubmissionGroups.labels.coordinator',
    domain: 'cases',
    definition:
      'Not a role: a live agent or team leader who holds one or more banks and files cases with them.',
    table: 'coordinator_banks',
    attributes: ['user_id', 'bank_code'],
  },
  {
    id: 'bank_workspace',
    name: 'Bank workspace',
    domain: 'cases',
    definition:
      'A shared space per bank with threads, posts and pins between staff and the bank.',
    table: 'bank_workspaces',
    attributes: ['bank_code'],
  },

  // Desk
  {
    id: 'desk_company',
    name: 'Desk company',
    synonyms: ['company', 'business', 'trade licence'],
    domain: 'desk',
    definition:
      'A business customer on the case desk, keyed by normalised trade licence. Duplicates are merged (merged_into).',
    table: 'desk_customers',
    attributes: ['trade_licence_no', 'legal_name', 'merged_into'],
  },
  {
    id: 'desk_application',
    name: 'Desk application',
    domain: 'desk',
    definition:
      'A numbered application (TC-YY-NNNNN) for a desk company; each bank case under it is TC-YY-NNNNN-BBB.',
    table: 'desk_applications',
    attributes: ['app_number', 'owner_user_id', 'status'],
  },
  {
    id: 'intake_item',
    name: 'Intake item',
    synonyms: ['desk upload'],
    domain: 'desk',
    definition:
      'One uploaded document on the desk, judged and sorted into a bank’s queue, then filed into a case or rejected.',
    table: 'intake_items',
    attributes: [
      'state',
      'bank_code',
      'doc_key',
      'queue_bank_code',
      'filed_case_id',
      'decided_by',
    ],
  },

  // Documents
  {
    id: 'customer_document',
    name: 'Customer document',
    synonyms: ['document', 'attachment', 'upload'],
    labelKey: 'Inbox.composer.document',
    domain: 'documents',
    definition:
      'A file a customer sent (in a chat or submission group) or staff uploaded, kept in the contact’s folder; duplicates are detected by hash.',
    table: 'customer_documents',
    attributes: [
      'kind',
      'source',
      'mime',
      'original_name',
      'status',
      'sha256',
      'case_id',
    ],
  },

  // Groups
  {
    id: 'work_group',
    name: 'Work group',
    labelKey: 'Sidebar.whatsappGroups',
    domain: 'groups',
    definition:
      'A WhatsApp group on a company or personal number. Personal-number groups are read and reply only.',
    table: 'whatsapp_groups',
    attributes: ['name', 'wa_group_id', 'our_role', 'personal_owner_id'],
  },
  {
    id: 'deal_room',
    name: 'Deal room',
    labelKey: 'Settings.teamChat.export.kind.deal_room',
    domain: 'groups',
    definition:
      'A Meta WhatsApp group for one contact (and optionally one deal), with a team chat channel for notes. Bank guests may take part.',
    table: 'deal_rooms',
    attributes: ['subject', 'status', 'wa_group_id', 'window_until'],
    access: 'deal_room_access; guests never read deal_rooms directly.',
  },

  {
    id: 'bank_guest_policy',
    name: 'Bank guest access',
    domain: 'groups',
    definition:
      'Per bank code, whether that bank’s guests may take part in deal rooms and whether calls may be recorded with them.',
    table: 'bank_guest_policies',
    attributes: ['bank_code', 'guests_allowed', 'recording_allowed'],
  },

  // Team chat
  {
    id: 'chat_channel',
    name: 'Team chat channel',
    synonyms: ['internal channel', 'DM'],
    labelKey: 'Settings.teamChat.export.channelLabel',
    domain: 'team_chat',
    definition:
      'An internal channel: team, private, DM (2 to 8 people) or a deal room’s notes.',
    table: 'chat_channels',
    attributes: ['kind', 'name', 'topic', 'archived_at'],
  },
  {
    id: 'chat_message',
    name: 'Team chat message',
    domain: 'team_chat',
    definition:
      'A message between staff, in a channel or a thread. Never mixed with WhatsApp messages.',
    table: 'internal_messages',
    attributes: ['author_id', 'body', 'thread_root_id', 'reply_to_id'],
  },

  // Calls
  {
    id: 'call',
    name: 'Call',
    synonyms: ['phone call'],
    labelKey: 'Settings.auditLog.items.call',
    domain: 'calls',
    definition:
      'A phone call through the PBX, matched to a contact, chat and deal, with outcome and note.',
    table: 'calls',
    attributes: [
      'direction',
      'remote_number',
      'status',
      'started_at',
      'talk_seconds',
      'disposition',
      'user_id',
    ],
    access: 'pbx_can_view_call.',
  },
  {
    id: 'call_recording',
    name: 'Call recording',
    domain: 'calls',
    definition: 'The stored audio of a call.',
    table: 'call_recordings',
    attributes: ['storage_path', 'legal_hold', 'erased_at'],
  },
  {
    id: 'call_transcript',
    name: 'Call transcript',
    labelKey: 'CustomerTimeline.transcript.show',
    domain: 'calls',
    definition: 'The text of a recording; read only after an access-log row.',
    table: 'call_transcripts',
    attributes: ['status', 'language'],
  },
  {
    id: 'agent_review',
    name: 'Agent review',
    labelKey: 'Sidebar.agentReviews',
    domain: 'calls',
    definition:
      'A team leader’s review of a new agent’s call or chat, with an optional AI score. Never deleted.',
    table: 'agent_reviews',
    attributes: [
      'kind',
      'agent_id',
      'reviewer_id',
      'ai_score',
      'reviewer_score',
    ],
  },

  // Work
  {
    id: 'task',
    name: 'Task',
    synonyms: ['to-do', 'follow-up', 'reminder'],
    labelKey: 'Dashboard.home.tasks.kind.manual',
    domain: 'work',
    definition:
      'A to-do for a person, made by hand or by a system writer (missed call, call-back, journey, follow-up), optionally linked to a contact, chat and deal.',
    table: 'tasks',
    attributes: ['kind', 'source', 'title', 'assigned_to', 'due_at', 'status'],
    access:
      'tasks_select: admins, assignee, creator, contact viewers, leaders.',
  },
  {
    id: 'calendar_event',
    name: 'Calendar event',
    domain: 'work',
    definition:
      'An event with attendees and reminders; only the organiser edits.',
    table: 'calendar_events',
    attributes: ['title', 'start_at', 'end_at', 'rrule', 'visibility'],
  },
  {
    id: 'meeting',
    name: 'Meeting',
    labelKey: 'Reminders.alarm.meeting',
    domain: 'work',
    definition: 'An in-app video meeting with invitees and participants.',
    table: 'meetings',
    attributes: ['title', 'scheduled_start', 'host_user_id', 'status'],
  },
  {
    id: 'notetaker_session',
    name: 'Note taker session',
    labelKey: 'Sidebar.meetingNotes',
    domain: 'work',
    definition:
      'A bot that joins a Google Meet, transcribes it and writes notes, optionally linked to a contact.',
    table: 'notetaker_sessions',
    attributes: ['platform', 'status', 'notes_status'],
  },

  // Automation
  {
    id: 'automation',
    name: 'Automation',
    labelKey: 'CaseRules.caseTab.title',
    domain: 'automation',
    definition: 'A trigger and a list of steps that act on a contact or chat.',
    table: 'automations',
    attributes: ['name', 'trigger_type', 'is_active'],
  },
  {
    id: 'flow',
    name: 'Flow',
    synonyms: ['chat bot', 'bot'],
    labelKey: 'Sidebar.flows',
    domain: 'automation',
    definition: 'A chat bot graph of nodes that talks to a customer.',
    table: 'flows',
    attributes: ['name', 'status', 'trigger_type'],
  },
  {
    id: 'flow_run',
    name: 'Flow run',
    domain: 'automation',
    definition: 'One flow running in one conversation, with its variables.',
    table: 'flow_runs',
    attributes: ['status', 'current_node_key', 'vars', 'end_reason'],
  },
  {
    id: 'journey',
    name: 'Journey',
    labelKey: 'Dashboard.home.tasks.kind.journey',
    domain: 'automation',
    definition:
      'The journey bot’s file for one customer: a JSON workflow’s state, versioned, with an outbox of actions.',
    table: 'journey_files',
    attributes: ['workflow_key', 'product', 'state', 'version', 'closed_at'],
  },
  {
    id: 'staff_alert_rule',
    name: 'Staff alert rule',
    domain: 'automation',
    definition:
      'A daily check that WhatsApps staff on their personal numbers about their own activity. Never messages a customer.',
    table: 'staff_alert_rules',
    attributes: ['name', 'kind', 'check_time', 'enabled'],
  },

  // AI
  {
    id: 'ai_agent',
    name: 'AI agent',
    domain: 'ai',
    definition:
      'The workspace’s AI reply agent: provider, model, prompt, auto-reply and hand-off rules.',
    table: 'ai_configs',
    attributes: ['provider', 'model', 'is_active', 'auto_reply_enabled'],
  },
  {
    id: 'knowledge_document',
    name: 'Knowledge document',
    domain: 'ai',
    definition: 'Text the AI agent answers from, split into embedded chunks.',
    table: 'ai_knowledge_documents',
    attributes: ['title', 'managed_by'],
  },

  {
    id: 'agent_proposal',
    name: 'Agent proposal',
    synonyms: ['agent work', 'pending agent action'],
    domain: 'ai',
    definition:
      'One exact action an agent proposes on a record (for a case: move its stage, add a note, create an internal task or build its case file), with a short reason, waiting for a person to approve or reject it. Expires after 7 days.',
    table: 'agent_proposals',
    attributes: ['agent', 'tool', 'status', 'reason', 'assignee_user_id'],
    access:
      'The assignee, Superadmins and admins, and anyone who can read the case.',
  },
  {
    id: 'agent_tool_trust',
    name: 'Agent tool trust',
    domain: 'ai',
    definition:
      'How far an agent tool is trusted in a workspace: suggest, ask (the default) or auto, which needs a track record and is never allowed for tools that send or are dangerous.',
    table: 'agent_tool_trust',
    attributes: ['tool', 'level', 'set_by'],
    access: 'Every member reads it; only Superadmins and admins change it.',
  },

  // Knowledge
  {
    id: 'memory_item',
    name: 'Memory item',
    domain: 'knowledge',
    definition:
      'A redacted staff note about a customer, case or the workspace (scope_type, scope_id).',
    table: 'memory_items',
    attributes: ['scope_type', 'scope_id', 'kind', 'importance'],
    access: 'memory_can_read.',
  },
  {
    id: 'vault_item',
    name: 'Vault item',
    labelKey: 'Settings.sections.vault',
    domain: 'knowledge',
    definition:
      'A sensitive value (an identity number, an account number) encrypted by the app and replaced by a token elsewhere.',
    table: 'vault_items',
    attributes: ['token', 'kind', 'subject_type', 'subject_id'],
  },
  {
    id: 'brain_item',
    name: 'Brain item',
    labelKey: 'Sidebar.brain',
    domain: 'knowledge',
    definition:
      'A redacted, searchable piece of case knowledge (a note, reply, stage change, bank post). Off by default.',
    table: 'brain_items',
    attributes: ['source_kind', 'case_id', 'contact_id', 'bank_code'],
  },

  // HR
  {
    id: 'hr_chat',
    name: 'HR chat',
    labelKey: 'Sidebar.hr',
    domain: 'hr',
    definition:
      'The HR layer of a conversation: recruiter inbox (stage, outcome) or department inbox (topic). No row means not sorted.',
    table: 'hr_conversations',
    attributes: ['inbox', 'stage_key', 'topic', 'reply_state', 'outcome'],
    access: 'hr_can_see (the conversations_select predicate).',
  },
  {
    id: 'hr_line',
    name: 'HR line',
    domain: 'hr',
    definition: 'A WhatsApp number used for HR.',
    table: 'hr_lines',
    attributes: ['channel_id'],
  },

  // Integrations
  {
    id: 'api_key',
    name: 'API key',
    labelKey: 'Settings.apiKeys.apiKeyLabel',
    domain: 'integrations',
    definition: 'A key for the public v1 API, with resource:action scopes.',
    table: 'api_keys',
    attributes: ['name', 'key_prefix', 'scopes', 'revoked_at'],
  },
  {
    id: 'webhook_endpoint',
    name: 'Webhook endpoint',
    domain: 'integrations',
    definition: 'A URL that receives signed outbound events.',
    table: 'webhook_endpoints',
    attributes: ['url', 'events', 'is_active'],
  },
  {
    id: 'compass_customer',
    name: 'Compass customer',
    labelKey: 'Sidebar.compass',
    domain: 'integrations',
    definition:
      'A customer synced from Taamul Compass (the ERP). Kept apart from contacts and linked to one on first message.',
    table: 'compass_contacts',
    attributes: ['compass_id', 'phone_normalized', 'company'],
  },

  // Change checks
  {
    id: 'change_check_finding',
    name: 'Change check finding',
    domain: 'quality',
    definition:
      'A problem a rule check found in a change to a case, naming who made the change (maker) and who checks their work (checker). Resolved by itself once the problem is fixed, or dismissed by either of them.',
    table: 'change_check_findings',
    attributes: [
      'check_key',
      'status',
      'maker_user_id',
      'checker_user_id',
      'evidence',
    ],
    access:
      'Superadmins and admins, the maker, the checker, and anyone who can read the case.',
  },

  // Privacy
  {
    id: 'privacy_request',
    name: 'Privacy request',
    domain: 'privacy',
    definition:
      'A PDPL export or erasure, recorded by a hash of the contact, never their identity.',
    table: 'privacy_requests',
    attributes: ['kind', 'contact_hash', 'at'],
  },
];

export type Cardinality = '1:1' | '1:N' | 'N:1' | 'N:M';

export interface Relation {
  from: string;
  verb: string;
  to: string;
  cardinality: Cardinality;
  /**
   * The column that carries the link, `table.column`. `build.ts` marks
   * the relation `fk` when the migrations declare that column a foreign
   * key, else `convention`.
   */
  via: string;
  note?: string;
}

/** Read as: from — verb — to. Cardinality is from's side to to's. */
export const RELATIONS: readonly Relation[] = [
  // Tenancy
  {
    from: 'member',
    verb: 'is in',
    to: 'workspace',
    cardinality: 'N:1',
    via: 'profiles.account_id',
  },
  {
    from: 'member',
    verb: 'is the profile of',
    to: 'login',
    cardinality: 'N:1',
    via: 'profiles.user_id',
    note: 'One login, one profile per workspace, at most one active.',
  },
  {
    from: 'team',
    verb: 'is led by',
    to: 'login',
    cardinality: 'N:1',
    via: 'teams.leader_user_id',
  },
  {
    from: 'login',
    verb: 'belongs to',
    to: 'team',
    cardinality: 'N:M',
    via: 'team_members.team_id',
  },
  {
    from: 'department',
    verb: 'configures',
    to: 'workspace',
    cardinality: 'N:1',
    via: 'account_departments.account_id',
  },

  // Customers
  {
    from: 'contact',
    verb: 'is in',
    to: 'workspace',
    cardinality: 'N:1',
    via: 'contacts.account_id',
  },
  {
    from: 'contact',
    verb: 'is owned by',
    to: 'login',
    cardinality: 'N:1',
    via: 'contacts.user_id',
    note: 'The owner follows the contact’s chat (169).',
  },
  {
    from: 'contact',
    verb: 'is labelled',
    to: 'tag',
    cardinality: 'N:M',
    via: 'contact_tags.tag_id',
  },
  {
    from: 'consent_event',
    verb: 'is about',
    to: 'contact',
    cardinality: 'N:1',
    via: 'contact_consent_events.contact_id',
  },
  {
    from: 'contact',
    verb: 'has a value for',
    to: 'custom_field',
    cardinality: 'N:M',
    via: 'contact_custom_values.custom_field_id',
  },

  // Inbox
  {
    from: 'conversation',
    verb: 'is with',
    to: 'contact',
    cardinality: 'N:1',
    via: 'conversations.contact_id',
  },
  {
    from: 'conversation',
    verb: 'runs on',
    to: 'whatsapp_number',
    cardinality: 'N:1',
    via: 'conversations.channel_id',
  },
  {
    from: 'conversation',
    verb: 'replies from',
    to: 'whatsapp_number',
    cardinality: 'N:1',
    via: 'conversations.send_channel_id',
    note: 'Set when replies go out on another number than the chat arrived on.',
  },
  {
    from: 'conversation',
    verb: 'is assigned to',
    to: 'login',
    cardinality: 'N:1',
    via: 'conversations.assigned_agent_id',
  },
  {
    from: 'conversation',
    verb: 'is tagged',
    to: 'chat_tag',
    cardinality: 'N:1',
    via: 'conversations.chat_tag_id',
  },
  {
    from: 'conversation',
    verb: 'came from',
    to: 'broadcast',
    cardinality: 'N:1',
    via: 'conversations.campaign_broadcast_id',
  },
  {
    from: 'message',
    verb: 'is in',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'messages.conversation_id',
  },
  {
    from: 'message',
    verb: 'went through',
    to: 'whatsapp_number',
    cardinality: 'N:1',
    via: 'messages.channel_id',
  },
  {
    from: 'message',
    verb: 'replies to',
    to: 'message',
    cardinality: 'N:1',
    via: 'messages.reply_to_message_id',
  },
  {
    from: 'chat_tag',
    verb: 'is a sub-tag of',
    to: 'chat_tag',
    cardinality: 'N:1',
    via: 'chat_tags.parent_id',
  },
  {
    from: 'chat_note',
    verb: 'is on',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'conversation_notes.conversation_id',
  },
  {
    from: 'coordinator_share',
    verb: 'shares',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'conversation_coordinator_shares.conversation_id',
  },
  {
    from: 'coordinator_share',
    verb: 'is for',
    to: 'bank',
    cardinality: 'N:1',
    via: 'conversation_coordinator_shares.bank_code',
  },

  // Sales
  {
    from: 'pipeline_stage',
    verb: 'is in',
    to: 'pipeline',
    cardinality: 'N:1',
    via: 'pipeline_stages.pipeline_id',
  },
  {
    from: 'pipeline_stage',
    verb: 'follows',
    to: 'chat_tag',
    cardinality: 'N:1',
    via: 'pipeline_stages.auto_chat_tag_id',
    note: 'A chat arriving at the tag opens or moves a deal (create_deals_for_chat_tag).',
  },
  {
    from: 'contact',
    verb: 'plays a role on',
    to: 'deal',
    cardinality: 'N:M',
    via: 'deal_contacts.contact_id',
    note: 'Champion, decision maker, influencer, blocker, user or other (474).',
  },
  {
    from: 'sales_activity',
    verb: 'is logged on',
    to: 'deal',
    cardinality: 'N:1',
    via: 'sales_activities.deal_id',
  },
  {
    from: 'sales_activity',
    verb: 'is about',
    to: 'contact',
    cardinality: 'N:1',
    via: 'sales_activities.contact_id',
  },
  {
    from: 'deal',
    verb: 'is in',
    to: 'pipeline',
    cardinality: 'N:1',
    via: 'deals.pipeline_id',
  },
  {
    from: 'deal',
    verb: 'is at',
    to: 'pipeline_stage',
    cardinality: 'N:1',
    via: 'deals.stage_id',
  },
  {
    from: 'deal',
    verb: 'is for',
    to: 'contact',
    cardinality: 'N:1',
    via: 'deals.contact_id',
  },
  {
    from: 'deal',
    verb: 'started in',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'deals.conversation_id',
  },
  {
    from: 'deal',
    verb: 'is owned by',
    to: 'member',
    cardinality: 'N:1',
    via: 'deals.assigned_to',
    note: 'A profiles.id, while deals.user_id is a login id.',
  },
  {
    from: 'broadcast',
    verb: 'reaches',
    to: 'contact',
    cardinality: 'N:M',
    via: 'broadcast_recipients.contact_id',
  },
  {
    from: 'broadcast',
    verb: 'follows up with',
    to: 'flow',
    cardinality: 'N:1',
    via: 'broadcasts.follow_up_flow_id',
  },

  // Cases
  {
    from: 'submission_group',
    verb: 'is for',
    to: 'contact',
    cardinality: 'N:1',
    via: 'submission_groups.contact_id',
  },
  {
    from: 'submission_group',
    verb: 'is hosted on',
    to: 'whatsapp_number',
    cardinality: 'N:1',
    via: 'submission_groups.channel_id',
  },
  {
    from: 'case',
    verb: 'is opened from',
    to: 'submission_group',
    cardinality: '1:1',
    via: 'cases.group_id',
    note: 'One case per submission group.',
  },
  {
    from: 'case',
    verb: 'is filed with',
    to: 'bank',
    cardinality: 'N:1',
    via: 'cases.bank_code',
  },
  {
    from: 'case',
    verb: 'is for',
    to: 'contact',
    cardinality: 'N:1',
    via: 'cases.contact_id',
  },
  {
    from: 'case',
    verb: 'is worked by',
    to: 'login',
    cardinality: 'N:1',
    via: 'cases.agent_id',
  },
  {
    from: 'case',
    verb: 'is coordinated by',
    to: 'login',
    cardinality: 'N:1',
    via: 'cases.coordinator_id',
  },
  {
    from: 'case',
    verb: 'belongs to',
    to: 'desk_application',
    cardinality: 'N:1',
    via: 'cases.desk_application_id',
  },
  {
    from: 'case_task',
    verb: 'is on',
    to: 'case',
    cardinality: 'N:1',
    via: 'case_tasks.case_id',
  },
  {
    from: 'case_document',
    verb: 'is required by',
    to: 'case',
    cardinality: 'N:1',
    via: 'case_documents.case_id',
  },
  {
    from: 'case_file',
    verb: 'is filed to',
    to: 'case',
    cardinality: 'N:1',
    via: 'case_document_files.case_id',
  },
  {
    from: 'case_file',
    verb: 'is a copy of',
    to: 'customer_document',
    cardinality: 'N:1',
    via: 'case_document_files.customer_document_id',
  },
  {
    from: 'case_note',
    verb: 'is on',
    to: 'case',
    cardinality: 'N:1',
    via: 'case_notes.case_id',
  },
  {
    from: 'sla_timer',
    verb: 'times',
    to: 'case',
    cardinality: 'N:1',
    via: 'case_sla_timers.case_id',
  },
  {
    from: 'coordinator',
    verb: 'holds',
    to: 'bank',
    cardinality: 'N:1',
    via: 'coordinator_banks.bank_code',
  },
  {
    from: 'coordinator',
    verb: 'is',
    to: 'login',
    cardinality: 'N:1',
    via: 'coordinator_banks.user_id',
  },
  {
    from: 'bank_workspace',
    verb: 'is for',
    to: 'bank',
    cardinality: '1:1',
    via: 'bank_workspaces.bank_code',
  },
  {
    from: 'member',
    verb: 'is a guest under',
    to: 'bank_guest_policy',
    cardinality: 'N:1',
    via: 'profiles.bank_code',
    note: 'Bank guests only. Matched on upper(btrim(bank_code)), no foreign key; not a case_banks code.',
  },

  // Desk
  {
    from: 'desk_application',
    verb: 'is for',
    to: 'desk_company',
    cardinality: 'N:1',
    via: 'desk_applications.customer_id',
  },
  {
    from: 'desk_company',
    verb: 'was merged into',
    to: 'desk_company',
    cardinality: 'N:1',
    via: 'desk_customers.merged_into',
  },
  {
    from: 'intake_item',
    verb: 'is for',
    to: 'bank',
    cardinality: 'N:1',
    via: 'intake_items.bank_code',
  },
  {
    from: 'intake_item',
    verb: 'is about',
    to: 'contact',
    cardinality: 'N:1',
    via: 'intake_items.contact_id',
  },
  {
    from: 'intake_item',
    verb: 'is filed into',
    to: 'case',
    cardinality: 'N:1',
    via: 'intake_items.filed_case_id',
  },
  {
    from: 'intake_item',
    verb: 'became',
    to: 'case_file',
    cardinality: 'N:1',
    via: 'intake_items.file_id',
  },

  {
    from: 'intake_item',
    verb: 'waits in the queue of',
    to: 'bank',
    cardinality: 'N:1',
    via: 'intake_items.queue_bank_code',
    note: 'Bank codes are unique per workspace: join on (account_id, code).',
  },

  // Documents
  {
    from: 'customer_document',
    verb: 'belongs to',
    to: 'contact',
    cardinality: 'N:1',
    via: 'customer_documents.contact_id',
  },
  {
    from: 'customer_document',
    verb: 'arrived in',
    to: 'message',
    cardinality: 'N:1',
    via: 'customer_documents.message_id',
  },
  {
    from: 'customer_document',
    verb: 'is filed to',
    to: 'case',
    cardinality: 'N:1',
    via: 'customer_documents.case_id',
  },

  {
    from: 'customer_document',
    verb: 'arrived in',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'customer_documents.conversation_id',
  },

  // Groups
  {
    from: 'work_group',
    verb: 'is hosted on',
    to: 'whatsapp_number',
    cardinality: 'N:1',
    via: 'whatsapp_groups.channel_id',
  },
  {
    from: 'deal_room',
    verb: 'is for',
    to: 'contact',
    cardinality: 'N:1',
    via: 'deal_rooms.contact_id',
  },
  {
    from: 'deal_room',
    verb: 'is about',
    to: 'deal',
    cardinality: 'N:1',
    via: 'deal_rooms.deal_id',
  },
  {
    from: 'deal_room',
    verb: 'is hosted on',
    to: 'whatsapp_number',
    cardinality: 'N:1',
    via: 'deal_rooms.whatsapp_config_id',
    note: 'Meta numbers only.',
  },
  {
    from: 'deal_room',
    verb: 'keeps notes in',
    to: 'chat_channel',
    cardinality: '1:1',
    via: 'deal_rooms.channel_id',
  },

  // Team chat
  {
    from: 'chat_message',
    verb: 'is posted in',
    to: 'chat_channel',
    cardinality: 'N:1',
    via: 'internal_messages.channel_id',
  },
  {
    from: 'chat_message',
    verb: 'is in the thread of',
    to: 'chat_message',
    cardinality: 'N:1',
    via: 'internal_messages.thread_root_id',
  },
  {
    from: 'chat_channel',
    verb: 'is open to',
    to: 'team',
    cardinality: 'N:M',
    via: 'chat_channel_teams.team_id',
  },

  // Calls
  {
    from: 'call',
    verb: 'is with',
    to: 'contact',
    cardinality: 'N:1',
    via: 'calls.contact_id',
  },
  {
    from: 'call',
    verb: 'is about',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'calls.conversation_id',
  },
  {
    from: 'call',
    verb: 'is about',
    to: 'deal',
    cardinality: 'N:1',
    via: 'calls.deal_id',
  },
  {
    from: 'call',
    verb: 'is handled by',
    to: 'login',
    cardinality: 'N:1',
    via: 'calls.user_id',
  },
  {
    from: 'call_recording',
    verb: 'records',
    to: 'call',
    cardinality: '1:1',
    via: 'call_recordings.call_id',
  },
  {
    from: 'call_transcript',
    verb: 'transcribes',
    to: 'call_recording',
    cardinality: '1:1',
    via: 'call_transcripts.call_id',
  },
  {
    from: 'agent_review',
    verb: 'reviews',
    to: 'call',
    cardinality: 'N:1',
    via: 'agent_reviews.call_id',
  },
  {
    from: 'agent_review',
    verb: 'reviews',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'agent_reviews.conversation_id',
  },
  {
    from: 'agent_review',
    verb: 'is about',
    to: 'login',
    cardinality: 'N:1',
    via: 'agent_reviews.agent_id',
  },

  // Work
  {
    from: 'task',
    verb: 'is about',
    to: 'contact',
    cardinality: 'N:1',
    via: 'tasks.contact_id',
  },
  {
    from: 'task',
    verb: 'is about',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'tasks.conversation_id',
  },
  {
    from: 'task',
    verb: 'is about',
    to: 'deal',
    cardinality: 'N:1',
    via: 'tasks.deal_id',
  },
  {
    from: 'task',
    verb: 'is assigned to',
    to: 'login',
    cardinality: 'N:1',
    via: 'tasks.assigned_to',
  },
  {
    from: 'calendar_event',
    verb: 'is organised by',
    to: 'login',
    cardinality: 'N:1',
    via: 'calendar_events.created_by',
  },
  {
    from: 'meeting',
    verb: 'is hosted by',
    to: 'login',
    cardinality: 'N:1',
    via: 'meetings.host_user_id',
  },
  {
    from: 'notetaker_session',
    verb: 'is about',
    to: 'contact',
    cardinality: 'N:1',
    via: 'notetaker_sessions.contact_id',
  },

  // Automation
  {
    from: 'flow_run',
    verb: 'runs',
    to: 'flow',
    cardinality: 'N:1',
    via: 'flow_runs.flow_id',
  },
  {
    from: 'flow_run',
    verb: 'talks in',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'flow_runs.conversation_id',
  },
  {
    from: 'flow_run',
    verb: 'is with',
    to: 'contact',
    cardinality: 'N:1',
    via: 'flow_runs.contact_id',
  },
  {
    from: 'journey',
    verb: 'is for',
    to: 'contact',
    cardinality: 'N:1',
    via: 'journey_files.contact_id',
  },
  {
    from: 'journey',
    verb: 'talks in',
    to: 'conversation',
    cardinality: 'N:1',
    via: 'journey_files.conversation_id',
  },
  {
    from: 'staff_alert_rule',
    verb: 'sends from',
    to: 'whatsapp_number',
    cardinality: 'N:1',
    via: 'staff_alert_rules.channel_id',
  },
  {
    from: 'staff_alert_rule',
    verb: 'uses',
    to: 'message_template',
    cardinality: 'N:1',
    via: 'staff_alert_rules.template_id',
  },

  {
    from: 'flow_run',
    verb: 'was started by',
    to: 'broadcast',
    cardinality: 'N:1',
    via: 'flow_runs.broadcast_id',
    note: 'A broadcast’s follow-up flow.',
  },

  // AI and knowledge
  {
    from: 'ai_agent',
    verb: 'hands off to',
    to: 'login',
    cardinality: 'N:1',
    via: 'ai_configs.handoff_agent_id',
  },
  {
    from: 'brain_item',
    verb: 'is about',
    to: 'case',
    cardinality: 'N:1',
    via: 'brain_items.case_id',
  },
  {
    from: 'brain_item',
    verb: 'is about',
    to: 'contact',
    cardinality: 'N:1',
    via: 'brain_items.contact_id',
  },

  // HR
  {
    from: 'hr_chat',
    verb: 'extends',
    to: 'conversation',
    cardinality: '1:1',
    via: 'hr_conversations.conversation_id',
  },
  {
    from: 'hr_line',
    verb: 'is',
    to: 'whatsapp_number',
    cardinality: '1:1',
    via: 'hr_lines.channel_id',
  },

  // Agent work
  {
    from: 'agent_proposal',
    verb: 'is about',
    to: 'case',
    cardinality: 'N:1',
    via: 'agent_proposals.case_id',
  },
  {
    from: 'agent_proposal',
    verb: 'waits for',
    to: 'login',
    cardinality: 'N:1',
    via: 'agent_proposals.assignee_user_id',
  },
  {
    from: 'agent_proposal',
    verb: 'was decided by',
    to: 'login',
    cardinality: 'N:1',
    via: 'agent_proposals.decided_by',
  },

  // Change checks
  {
    from: 'change_check_finding',
    verb: 'is about',
    to: 'case',
    cardinality: 'N:1',
    via: 'change_check_findings.case_id',
  },
  {
    from: 'change_check_finding',
    verb: 'was made by',
    to: 'login',
    cardinality: 'N:1',
    via: 'change_check_findings.maker_user_id',
  },
  {
    from: 'change_check_finding',
    verb: 'is checked by',
    to: 'login',
    cardinality: 'N:1',
    via: 'change_check_findings.checker_user_id',
  },

  // Integrations
  {
    from: 'webhook_endpoint',
    verb: 'is owned by',
    to: 'api_key',
    cardinality: 'N:1',
    via: 'webhook_endpoints.api_key_id',
  },
  {
    from: 'compass_customer',
    verb: 'is linked to',
    to: 'contact',
    cardinality: 'N:1',
    via: 'compass_contacts.contact_id',
  },
];
