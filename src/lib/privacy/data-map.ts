/**
 * The PDPL data map (UAE Federal Decree-Law 45/2021), port of package
 * 033h fitted to this schema. Every table a migration creates is in
 * exactly one of PERSONAL (holds data about a customer: a person outside
 * the staff) or NOT_PERSONAL; `data-map.test.ts` parses
 * supabase/migrations and fails on a table in neither.
 *
 * For each personal table:
 *   link    how a customer's rows are found (contact = contacts.id,
 *           conversation / case / deal / … = through that parent's
 *           contact, phone = a number equal to one of the contact's,
 *           scope = memory / vault subject, desk = a desk company)
 *   class   identifier | content | special (identity documents, KYC)
 *   erase   delete | anonymise | retain (with `retain`, a reason)
 *   exported  whether privacy_subject_export includes it
 *
 * The SQL of migrations 221 (export) and 222 (erase) implements this
 * map, plus, from 229 on, the functions a migration registers in
 * `privacy_extensions` (221 and 222 call every one); `data-map.test.ts`
 * checks they name every table the map says they cover.
 * docs/privacy.md is the operator contract.
 */

export type Link =
  | 'contact'
  | 'conversation'
  | 'message'
  | 'case'
  | 'submission_group'
  | 'deal'
  | 'deal_room'
  | 'whatsapp_group'
  | 'call'
  | 'flow_run'
  | 'journey_file'
  | 'brain_item'
  | 'phone'
  | 'scope'
  | 'desk';

export type DataClass = 'identifier' | 'content' | 'special';
export type EraseAction = 'delete' | 'anonymise' | 'retain';

export interface PersonalTable {
  link: Link;
  class: DataClass;
  erase: EraseAction;
  /** Why a table is kept (erase 'retain') or left out of the export. */
  reason?: string;
  exported: boolean;
}

const KYC =
  'KYC/AML and bank case record: kept under Federal Decree-Law 20/2018 and CBUAE rules until counsel says otherwise';
const CONSENT = 'proof of consent or opt-out: kept so the decision is honoured';
const AUDIT = 'audit trail: kept, holds no message text';

export const PERSONAL: Readonly<Record<string, PersonalTable>> = {
  // The customer and their chats
  contacts: {
    link: 'contact',
    class: 'identifier',
    erase: 'anonymise',
    exported: true,
    reason:
      'the row stays (as "Erased customer") so cases and consent keep their reference',
  },
  contact_custom_values: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  contact_notes: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  contact_tags: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  contact_consent_events: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: CONSENT,
    exported: true,
  },
  contact_suppressions: {
    link: 'phone',
    class: 'identifier',
    erase: 'anonymise',
    reason:
      'opt-outs of numbers whose contact is gone, by keyed hash, and of numbers a contact left (contact_id): the erase drops who deleted it and whose it was, and keeps the hash and dates',
    exported: true,
  },
  conversations: {
    link: 'contact',
    class: 'content',
    erase: 'anonymise',
    exported: true,
  },
  messages: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  message_reactions: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'emoji only',
  },
  // What a customer said in a voice note, from the operator's own speech
  // service (453), for the morning brief and AI drafts. Gone with its
  // message; erased and exported with the customer (privacy_voice_notes_*).
  voice_note_transcripts: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  message_translations: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  message_reminder_suggestions: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'derived from messages',
  },
  conversation_events: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // A chat shared into Team chat as a card (087): its frozen copy holds
  // the customer's name, masked number, company and two message excerpts.
  // 406's privacy_extensions hooks export it and empty it (the card stays);
  // 406's trigger empties it too when its conversation is deleted.
  shared_conversations: {
    link: 'conversation',
    class: 'content',
    erase: 'anonymise',
    exported: true,
  },
  // Team notes inside the chat (241): erased and exported through
  // privacy_extensions.
  conversation_notes: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // 387: a chat's conversion chance, one row per check (numbers and
  // codes, no text); exported and erased through privacy_extensions.
  conversation_conversion_scores: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // 359: a meeting note taker session linked to a customer (contact_id):
  // its transcript and AI notes. Unlinked sessions name no customer.
  notetaker_sessions: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // 400: a customer's WhatsApp history imported from a phone backup (its
  // runs and messages, media in wa-history-media); exported and erased,
  // media included, through privacy_extensions.
  wa_history_imports: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  wa_history_messages: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  conversation_insight_events: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'derived from messages',
  },
  conversation_coordinator_shares: {
    link: 'conversation',
    class: 'identifier',
    erase: 'delete',
    exported: false,
    reason: 'staff access grant',
  },
  compose_check_events: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'staff draft check codes',
  },
  ai_reply_events: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'bot outcome codes',
  },
  ai_usage_log: {
    link: 'conversation',
    class: 'identifier',
    erase: 'anonymise',
    exported: false,
    reason: 'token counts for billing; the conversation link is cleared',
  },
  ai_knowledge_gaps: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  ts_decision_log: {
    link: 'contact',
    class: 'content',
    erase: 'anonymise',
    exported: false,
    reason:
      'hashed safety-check log, append-only: the person is taken out of it (063, 262)',
  },
  notifications: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'staff bells',
  },
  push_outbox: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'staff push queue',
  },
  team_activity_blocks: {
    link: 'conversation',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  team_activity_unlocks: {
    link: 'conversation',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  automation_logs: {
    link: 'contact',
    class: 'identifier',
    erase: 'delete',
    exported: false,
    reason: 'rule run log',
  },
  automation_pending_executions: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'queued steps',
  },
  broadcast_recipients: {
    link: 'contact',
    class: 'identifier',
    erase: 'anonymise',
    exported: true,
  },
  // An unsent draft's wizard state may hold a CSV audience (phones,
  // names): 256's privacy_extensions hooks export the matching rows and
  // delete the draft state.
  broadcast_drafts: {
    link: 'phone',
    class: 'identifier',
    erase: 'delete',
    exported: true,
  },
  // 264: a raw inbound event until it is processed (a dead one 14 days):
  // the customer's number and words. 368's privacy_extensions hooks
  // export the rows naming the contact's number and settle them as done
  // with the payload emptied.
  webhook_inbox: {
    link: 'phone',
    class: 'content',
    erase: 'anonymise',
    exported: true,
  },
  flow_runs: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  flow_run_events: {
    link: 'flow_run',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'derived from the run',
  },
  journey_files: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  journey_outbox: {
    link: 'journey_file',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'derived from the journey file',
  },
  journey_processed_events: {
    link: 'journey_file',
    class: 'identifier',
    erase: 'delete',
    exported: false,
    reason: 'event ids',
  },
  journey_optin_claims: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: CONSENT,
    exported: true,
  },
  tasks: { link: 'contact', class: 'content', erase: 'delete', exported: true },
  callback_requests: {
    link: 'contact',
    class: 'identifier',
    erase: 'delete',
    exported: true,
  },
  deals: {
    link: 'contact',
    class: 'content',
    erase: 'anonymise',
    exported: true,
    reason:
      'the pipeline row stays (title and notes cleared) so deal rooms and reports keep their reference',
  },
  // 472: logged calls, meetings and messages; erased (deleted) and
  // exported through privacy_extensions ('sales_activities'), with the
  // activities on the customer's deals.
  // 474: a contact's role on a deal; exported and erased (deleted)
  // through privacy_extensions ('deal_contacts').
  deal_contacts: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // 478: a deal's qualification checklist; the notes are cleared
  // (privacy_extensions 'deal_qualification'), the statuses kept.
  deal_qualification: {
    link: 'deal',
    class: 'content',
    erase: 'anonymise',
    exported: true,
  },
  sales_activities: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  deal_files: {
    link: 'deal',
    class: 'special',
    erase: 'delete',
    exported: true,
  },
  compass_contacts: {
    link: 'contact',
    class: 'identifier',
    erase: 'anonymise',
    exported: true,
  },
  compass_notifications: {
    link: 'contact',
    class: 'content',
    erase: 'anonymise',
    exported: true,
  },
  // 315: queued events, and delivered ones for 7 days: an opt-out carries
  // the number, a lead the contact.
  webhook_event_outbox: {
    link: 'contact',
    class: 'identifier',
    erase: 'delete',
    exported: true,
  },
  // 305: ids and a hash of the request, 30 days; also goes with its message.
  // A broadcast's key names no contact.
  v1_message_keys: {
    link: 'contact',
    class: 'identifier',
    erase: 'delete',
    exported: true,
  },
  personal_history_import_chats: {
    link: 'phone',
    class: 'identifier',
    erase: 'retain',
    reason:
      "import progress of a staff member's personal number; holds a chat id, no messages",
    exported: false,
  },
  // Calls
  calls: {
    link: 'contact',
    class: 'content',
    erase: 'anonymise',
    exported: true,
  },
  call_live: {
    link: 'contact',
    class: 'identifier',
    erase: 'delete',
    exported: false,
    reason: 'live state, minutes long',
  },
  call_recordings: {
    link: 'call',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // The text of a recording (357): erased and exported with it.
  call_transcripts: {
    link: 'call',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // A call's analysis (402), derived from its transcript and gone with
  // it. The export holds the insights only: the coaching is about our
  // staff, not the customer.
  call_analyses: {
    link: 'call',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // A call in the analysis trial (448): its text and analysis by another
  // company's models, and what they cost. Goes with its recording; the
  // export holds the text and the insights, not the coaching.
  call_trial_calls: {
    link: 'call',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // The morning brief (453): a staff member's daily list of their chats,
  // naming customers, with an AI line read from each chat's messages.
  // Erasing a customer deletes every brief that names them
  // (contact_ids); the export lists the AI lines about them. Kept 14
  // days.
  morning_briefs: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // The morning brief agent (458): reply drafts a staff member may approve
  // from WhatsApp, naming the customer and holding AI text read from their
  // chat. Erased and exported with the customer; kept 14 days.
  morning_brief_drafts: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // 458: one row per holding reply a waiting customer was sent (when and
  // whether it went, no text). Erased and exported with the customer.
  morning_brief_holding: {
    link: 'contact',
    class: 'identifier',
    erase: 'delete',
    exported: true,
  },
  // 458: what the morning brief agent did by itself (a draft sent, a
  // reminder moved, a chat handed over, a holding reply), by ids and
  // times. The chat's id goes when the chat does.
  morning_brief_agent_actions: {
    link: 'conversation',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  // A team leader's review of a new agent's call or chat (403). Never
  // deleted: an erasure clears its customer-derived AI text only (the
  // scores, the leader's notes, who and when stay). The export holds
  // that AI text while it lasts.
  agent_reviews: {
    link: 'contact',
    class: 'content',
    erase: 'anonymise',
    exported: true,
  },
  // Agent work (428): an action an agent proposed on a case for a person
  // to approve. Mostly ids and codes with a short redacted reason, but
  // its args are the exact tool arguments: case_add_note's carry the
  // proposed note's text (at most 1,000 characters, redacted with
  // lib/memory/redact before it is stored, as the reason is) and
  // case_task_create's the proposed task's title (at most 120 characters,
  // from a checklist label or a timer's name; case_file_build's carry the
  // case id only): content about the customer
  // of the case, so personal. Kept with the case as its
  // decision trail (who approved which change), as case_notes are, and
  // exported as they are: a proposed note that never ran (rejected,
  // expired) exists nowhere else (428's privacy_agent_proposals_export).
  agent_proposals: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  call_access_log: {
    link: 'call',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  pbx_audit: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  // Documents
  customer_doc_folders: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  customer_documents: {
    link: 'contact',
    class: 'special',
    erase: 'delete',
    exported: true,
    reason: 'a document filed to a case is kept with the case (KYC)',
  },
  // 386: the text read from a customer document, its detected fields and
  // the enhanced copy's path: as sensitive as the document. Erased with
  // the document (a document filed to a case keeps its reading).
  customer_doc_readings: {
    link: 'contact',
    class: 'special',
    erase: 'delete',
    exported: true,
    reason: 'the reading of a document filed to a case is kept with it (KYC)',
  },
  // Cases (KYC/AML: kept)
  cases: {
    link: 'contact',
    class: 'special',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  case_stage_history: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  case_notes: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  case_documents: {
    link: 'case',
    class: 'special',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  case_doc_requests: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  case_document_files: {
    link: 'case',
    class: 'special',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  case_outcome_reasons: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  case_bank_contacts: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  case_tasks: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  case_intake_prompts: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_detail_log: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_reassign_history: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_file_builds: {
    link: 'case',
    class: 'special',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_file_build_reservations: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_file_downloads: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  case_file_ready_marks: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_macro_log: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  case_note_mentions: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: 'staff mentions',
    exported: false,
  },
  case_rule_runs: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  case_sla_state_log: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_sla_timers: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_snooze_log: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  case_takeover_log: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  case_task_status_log: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  case_view_audit: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  bank_ws_actions: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  bank_ws_posts: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  desk_customers: {
    link: 'desk',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  desk_applications: {
    link: 'desk',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  desk_customer_contacts: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason:
      'KYC: who acts for a company account (the contact row itself is anonymised)',
    exported: true,
  },
  desk_digest_outbox: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  desk_doc_consents: {
    link: 'desk',
    class: 'identifier',
    erase: 'retain',
    reason: CONSENT,
    exported: true,
  },
  // 248: who previewed which upload / tray document (ids and a time only)
  desk_file_previews: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  desk_tray: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // 358: which case was suggested for a tray item and what the sorter did
  // (ids, an outcome word and times only)
  desk_suggestion_outcomes: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  intake_items: {
    link: 'contact',
    class: 'special',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  // 367: Jev's answers on an upload (option labels, probabilities and a
  // state hash; no document text), with the person's final decision.
  // Goes with its upload (ON DELETE CASCADE). 394: also J9 on a filed
  // case file (which earlier file it was compared with), going with
  // either file.
  desk_judgments: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  // 367: Jev's tries on an upload that stored nothing (an error code, or
  // nothing to ask), so it is retried at most 3 times. No text.
  desk_judge_attempts: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  // 394: Jev's tries at J9 on a filed case file that stored nothing (an
  // error code, or nothing to compare), so it is retried at most 3 times.
  // No text.
  desk_file_judge_attempts: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  intake_item_events: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  // Submission groups (the case's WhatsApp group)
  submission_groups: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  // 445: the tracker's status words and their times; no message text.
  submission_status_log: {
    link: 'submission_group',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  submission_group_messages: {
    link: 'submission_group',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: true,
  },
  submission_group_added_numbers: {
    link: 'submission_group',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  submission_group_access: {
    link: 'submission_group',
    class: 'identifier',
    erase: 'retain',
    reason: 'staff access list',
    exported: false,
  },
  submission_group_reads: {
    link: 'submission_group',
    class: 'identifier',
    erase: 'retain',
    reason: 'staff read markers',
    exported: false,
  },
  submission_group_audit: {
    link: 'submission_group',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  // Deal rooms and WhatsApp groups
  deal_rooms: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason:
      "the room is the deal's; its customer participants are erased below",
    exported: true,
  },
  deal_room_participants: {
    link: 'contact',
    class: 'identifier',
    erase: 'anonymise',
    exported: true,
  },
  deal_room_join_requests: {
    link: 'phone',
    class: 'identifier',
    erase: 'delete',
    exported: false,
    reason: 'join requests, minutes long',
  },
  participant_consents: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: CONSENT,
    exported: true,
  },
  // A room's group messages are also what the deal room summary agent
  // (436, AI purpose `deal_room_summary`) reads: only when a staff
  // manager approves, through their RLS, masked before the AI
  // (`assertAiTransfer`); the summary goes only into the room's Team
  // notes (internal_messages below), never to a guest or the customer.
  group_messages: {
    link: 'deal_room',
    class: 'content',
    erase: 'anonymise',
    exported: true,
    reason: "the customer participant's own messages are emptied",
  },
  group_message_receipts: {
    link: 'deal_room',
    class: 'identifier',
    erase: 'delete',
    exported: false,
    reason: 'read receipts',
  },
  whatsapp_group_participants: {
    link: 'contact',
    class: 'identifier',
    erase: 'anonymise',
    exported: true,
  },
  whatsapp_group_messages: {
    link: 'phone',
    class: 'content',
    erase: 'anonymise',
    exported: true,
  },
  whatsapp_message_costs: {
    link: 'phone',
    class: 'identifier',
    erase: 'anonymise',
    exported: false,
    reason: 'billing ledger; the recipient number is cleared',
  },
  // HR
  hr_conversations: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  hr_stage_history: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  hr_rule_fired: {
    link: 'conversation',
    class: 'identifier',
    erase: 'delete',
    exported: false,
    reason: 'rule ledger',
  },
  hr_agent_drafts: {
    link: 'conversation',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  hr_automsg_outbox: {
    link: 'contact',
    class: 'content',
    erase: 'anonymise',
    exported: true,
    reason: 'the row stays for the daily cap and dedupe; body cleared',
  },
  hr_automsg_consent: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: CONSENT,
    exported: true,
  },
  // Memory, brain, vault
  memory_items: {
    link: 'scope',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  memory_acl: {
    link: 'scope',
    class: 'identifier',
    erase: 'anonymise',
    exported: false,
    reason: 'staff access grants: revoked, the rows stay (129)',
  },
  memory_audit: {
    link: 'scope',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  brain_items: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  brain_embeddings: {
    link: 'brain_item',
    class: 'content',
    erase: 'delete',
    exported: false,
    reason: 'derived vectors',
  },
  brain_contact_marks: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: 'keeps the customer out of the brain',
    exported: false,
  },
  brain_pages: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  brain_item_replacements: {
    link: 'brain_item',
    class: 'identifier',
    erase: 'retain',
    reason: 'item ids and the staff actor only, no text; goes with its items',
    exported: false,
  },
  vault_items: {
    link: 'scope',
    class: 'special',
    erase: 'delete',
    exported: true,
    reason:
      'listed by token and kind; values stay encrypted (no bulk decrypt path)',
  },
  vault_audit: {
    link: 'scope',
    class: 'identifier',
    erase: 'retain',
    reason: AUDIT,
    exported: false,
  },
  case_review_drafts: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  // 429: customer-withdrawal requests (reason, decisions), the agents'
  // questions to staff with their answers (may describe the customer), and
  // the daily follow-up checks. Part of the bank case record.
  case_withdrawal_requests: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_agent_questions: {
    link: 'case',
    class: 'content',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_followup_checks: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  // 451: the reminders to fund an approved account (ids, dates and a
  // status, no text) and who stopped them for a case.
  case_funding_messages: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  case_funding_stops: {
    link: 'case',
    class: 'identifier',
    erase: 'retain',
    reason: KYC,
    exported: false,
  },
  // Case CSAT (246): the rating requests and the customer's 1-5 ratings
  case_csat_requests: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  case_csat_responses: {
    link: 'contact',
    class: 'content',
    erase: 'delete',
    exported: true,
  },
  // PDPL itself
  privacy_legal_holds: {
    link: 'contact',
    class: 'identifier',
    erase: 'retain',
    reason: 'the legal hold is itself a legal record, kept after release',
    exported: false,
  },
  // Sales app
  taamul_sales_contacts: {
    link: 'phone',
    class: 'identifier',
    erase: 'anonymise',
    exported: true,
  },
  taamul_sales_events: {
    link: 'phone',
    class: 'identifier',
    erase: 'retain',
    exported: false,
    reason: 'event ids; the snapshot is in taamul_sales_contacts',
  },
};

/** Tables with no data about a customer, by kind. */
export const NOT_PERSONAL: Readonly<Record<string, string>> =
  Object.fromEntries(
    (
      [
        [
          'config',
          [
            'account_departments',
            'ai_configs',
            'ai_insight_settings',
            // 290: the learn-from-team-answers switch and its last run.
            'kb_learn_settings',
            // 386: document reading's per-workspace switches.
            'doc_reading_settings',
            // 387: the conversion chance switch.
            'conversion_settings',
            // 343: the in-chat AI assistant's per-workspace switch.
            'inbox_assistant_settings',
            // 413: the automatic call reviews switch and why the job stopped.
            'agent_call_review_settings',
            // 359: the workspace's Vexa server (URL, encrypted key, bot name).
            'notetaker_settings',
            // 448: the call analysis trial's Together AI key, encrypted.
            'call_trial_settings',
            'assignment_settings',
            'automations',
            'automation_steps',
            'bank_guest_policies',
            'case_account_settings',
            'case_bank_stages',
            // 356: the running case number per workspace (a counter).
            'case_ref_counters',
            'case_banks',
            // 411: Taamul's commission rate per bank (admin-only config).
            'case_bank_commission',
            'case_csat_settings',
            'case_doc_requirements',
            'case_file_specs',
            'case_intake_templates',
            'case_macros',
            'case_rules',
            'case_saved_views',
            'case_sla_config',
            'case_status_stage_map',
            'case_task_templates',
            // 428: how far each agent tool is trusted (suggest / ask /
            // auto) per workspace: a tool name, a level, who and when.
            'agent_tool_trust',
            // 431: each case agent's on/off switch per workspace: an
            // agent key, a flag, who and when.
            'agent_settings',
            // 427: the change checker's on/off switch per check.
            'change_check_settings',
            'chat_dm_rules',
            'chat_role_permissions',
            'chat_tags',
            'chat_workspace_settings',
            'custom_fields',
            'deal_room_settings',
            'desk_bank_codes',
            'desk_digest_settings',
            // 355: which WhatsApp group feeds which bank's desk intake.
            'desk_group_links',
            // 366: the Ready check's gate on the packet build (a switch).
            'desk_gate_settings',
            // 367: Jev on desk uploads: switch, per-bank mode, thresholds.
            'desk_judge_banks',
            'desk_judge_settings',
            'desk_judge_thresholds',
            'desk_number_seq',
            'desk_settings',
            'contact_suppression_keys',
            'privacy_extensions',
            'flow_nodes',
            'flows',
            'hr_agent_settings',
            'hr_automsg_settings',
            'hr_automsg_templates',
            'hr_automsg_triggers',
            'hr_line_settings',
            'hr_lines',
            'hr_workflow_rules',
            'journey_settings',
            'message_templates',
            'meta_protection_settings',
            'pbx_service_details_settings',
            'pbx_service_map',
            'send_protection_caps',
            'recycle_settings',
            'pbx_bank_numbers',
            'pbx_connections',
            'pbx_did_routes',
            'pbx_settings',
            'pipeline_stages',
            'pipelines',
            'quick_replies',
            'response_settings',
            'saved_views',
            'tags',
            'team_activity_new_chat_notice',
            'team_activity_settings',
            'ts_account_settings',
            'ts_policy',
            'whatsapp_config',
            'whatsapp_routes',
            'webhook_endpoints',
            'broadcasts',
            'kb_entries',
            'kb_imports',
            // 152: the label IS a customer's question (phone numbers and other
            // identifiers masked when the gap is stored, names not). No link to
            // a person, so neither export nor erase reaches it: an erased
            // customer's label goes with the next daily recompute.
            'kb_gap_topics',
            'kb_gap_topic_members',
            // 290: gap ids and a keyed hash (HMAC, secret not in the
            // database) of the topic's label per learned draft, and when a
            // gap was last looked at; no message text. Erasing a customer
            // deletes their gaps: the ids leave the ledger, and an
            // unapproved draft left with fewer than two chats is deleted
            // (trigger). An approved entry stays. The entry's question and
            // answers (kb_entries) are the model's, screened for known names
            // and identifiers; a name nobody saved, or a nickname, can still
            // be in one, which is why an admin must read every draft. 318
            // keeps the drafted English answer beside the ledger row (same
            // screening) and clears it when any of its gaps is deleted.
            'kb_learned_drafts',
            // 318: general rules distilled from admins' reviews; a CHECK refuses
            // e-mails, links, long numbers and redaction masks.
            'kb_learn_skills',
            'kb_learn_looks',
            'ai_knowledge_chunks',
            'ai_knowledge_documents',
            // 384: the brain bundle applied to the workspace and its
            // history (company knowledge, bot settings, approved answers:
            // the brain repository refuses customer details), and the chat
            // tests run over it (scripted messages, the bot's replies, the
            // judge's verdicts). Staff ids only, no customer.
            'brain_sync_state',
            'brain_sync_runs',
            'brain_test_runs',
            'brain_test_results',
            'ts_label',
            'whatsapp_market_prefix',
            'whatsapp_rate_card',
          ],
        ],
        [
          'staff',
          [
            'accounts',
            'account_invitations',
            // 413: which of a new agent's calls were reviewed and the
            // agent's scores. No word of the call and no customer: the
            // text and the report are call_transcripts and call_analyses,
            // erased with the recording.
            'agent_call_reviews',
            'api_keys',
            'assignment_chat_limits',
            'assignment_rotation_state',
            'coordinator_banks',
            'coordinator_phones',
            'desk_bank_roles',
            'desk_leave',
            'hr_team_members',
            'member_presence',
            // 414: a member's own WhatsApp number, recorded for
            // information only (owners/admins and the person read it).
            'member_whatsapp_numbers',
            // 415: staff alert rules, their daily runs and the warnings
            // sent to a member's own number. Staff and their activity
            // counts only; no customer and no chat text.
            'staff_alert_rules',
            'staff_alert_runs',
            'staff_alert_sends',
            // 438: limits and who is told about cases left in To submit.
            'staff_alert_to_submit',
            // 451: when and how staff and customers hear of approved cases
            // that are not funded; switches and words, no customer.
            'staff_alert_unfunded',
            // 453: whether and when the morning brief goes out; a switch.
            'morning_brief_settings',
            // 458: what the morning brief may do by itself; switches,
            // caps and the holding reply's words, no customer.
            'morning_brief_agent_settings',
            // 444: the Returned to RO banner's switch and its words.
            'staff_alert_returned',
            'pbx_extensions',
            'pbx_presence',
            'profiles',
            'push_preferences',
            'push_subscriptions',
            // 255: which staff member may open which report.
            'report_access',
            'team_members',
            // 446: the last team a person left and who led it then.
            'member_last_teams',
            'teams',
            'vault_roles',
            'whatsapp_channel_members',
            'whatsapp_channel_teams',
            'calendar_events',
            'calendar_event_attendees',
            'calendar_reminders_sent',
            'meetings',
            'meeting_invitees',
            'meeting_messages',
            'meeting_notes',
            'meeting_participants',
            'meeting_removed_users',
            'chat_channels',
            'chat_channel_members',
            'chat_channel_restrictions',
            'chat_channel_teams',
            'chat_notifications',
            'chat_typing',
            'chat_voice_plays',
            // Staff chat. One kind of row is about a customer: a deal
            // room's AI summary note (436, author system, meta source
            // deal_room_summary, masked text). 436's privacy_extensions
            // hooks export those of the customer's rooms and empty them
            // ('[erased]', erased_at) on erasure. Known gap: 223's deal
            // room message retention does not clear these notes; and only
            // the newest 200 new messages are summarised per run.
            'internal_messages',
            'internal_message_edits',
            'internal_message_reactions',
            'message_attachments',
            'message_mentions',
            'message_mentions_broadcast',
            'message_pins',
            'saved_messages',
            'shared_calls',
            // 401: Team chat card of a WhatsApp history import (ids only;
            // the history itself is wa_history_messages, PERSONAL).
            'shared_wa_histories',
            'bank_workspaces',
            'bank_ws_pins',
            'bank_ws_threads',
            'bank_ws_post_retractions',
            'personal_history_imports',
            // 389: a personal number's group import progress (group ids
            // and names, as in whatsapp_groups; no messages).
            'personal_group_imports',
            'personal_group_import_groups',
            // 391: which personal number was reminded to reconnect in
            // which slot, and its holder. Staff only.
            'whatsapp_reconnect_reminders',
            // 471: when each of our numbers was down (its own phone, times
            // and counts). No customer.
            'whatsapp_outages',
            'team_activity_alerts',
            'case_file_spec_audit',
            'case_intake_template_audit',
            'whatsapp_group_managers',
            'whatsapp_group_reads',
            'whatsapp_groups',
            'whatsapp_group_invites',
            'whatsapp_group_tombstones',
            // Staff voices and generic scripts ({name} / {company}
            // placeholders, never a customer's details): migration 242.
            'voice_note_subjects',
            'voice_note_entries',
            'web_lead_forms',
          ],
        ],
        [
          'system',
          [
            'assist_audit',
            'assist_pending_actions',
            'assist_rate_events',
            'brain_audit',
            'chat_audit_log',
            // 455: a deal's stage/status/close-date/value changes. Ids,
            // statuses, dates and amounts only, no customer text; deleted
            // with the deal.
            'deal_history',
            'deal_room_audit',
            'edge_auth_failures',
            'edge_auth_locks',
            'edge_rate_events',
            'edge_seen_keys',
            'hr_automsg_audit',
            'meta_health_events',
            'meta_number_state',
            'meta_template_health',
            'pbx_connection_secrets',
            'pbx_events_raw',
            // 362: one outcome per call for call service details (ids,
            // outcome and times only); goes with its call (ON DELETE
            // CASCADE), the contact id is nulled when the contact goes.
            'pbx_service_details_log',
            // 360: the send guard's decisions (ids, template name, kind,
            // reason; no number or text), append-only as Meta-appeal
            // evidence and kept 90 days (370's daily purge), and the
            // per-day spend totals per scope.
            'send_protection_decisions',
            'send_protection_spend',
            // 326: when each workspace was last served (ids and times).
            'webhook_inbox_turns',
            // 333: the same for outbound webhooks.
            'webhook_outbox_turns',
            'workspace_audit',
            'privacy_requests',
            'privacy_retention_settings',
            // 237: which level rang whom per waiting episode (ids and
            // times only); goes with its chat (ON DELETE CASCADE).
            'response_escalations',
            // 344: which schedule occurrence of a time-based automation
            // ran for which chat (ids and times only); goes with its chat
            // (ON DELETE CASCADE).
            'automation_time_runs',
            'case_review_queue',
            // 427: a change check's finding on a case: ids, check and
            // status codes, stage names and dates; never message or
            // document text. Staff maker and checker ids only.
            'change_check_findings',
            // 427: per move to Approved or Funded, the checklist doc keys
            // missing at that moment (codes only, no text, no customer).
            'change_check_stage_docs',
            // 429: the daily follow-up's switch, run time and digest person.
            'case_followup_settings',
            'ai_transfer_basis',
            'ai_transfer_log',
            // 255: the chat tag change log holds ids and a time only
            // (no text, no customer) and goes with its chat (ON DELETE
            // CASCADE); the meta row is the day the log began.
            'chat_tag_history',
            'chat_tag_history_meta',
            // 288: a staff login's new address, good for two minutes and
            // gone within a day. No customer.
            'login_email_permits',
            // 355: per group message an outcome and reason code, the
            // intake item it became (220's, personal, mapped there) and
            // the reply state: ids, codes and times, no text, no number,
            // no contact. Goes with its group message (ON DELETE CASCADE).
            'desk_group_intake',
            // 364: which migration files were applied, their hashes and
            // the database role that applied them. No person.
            'migration_ledger',
            // 457: one row per WhatsApp group create a number made (ids
            // and a time only, no group name, no customer); kept two
            // days, deleted with the number or the workspace.
            'wa_group_creates',
          ],
        ],
      ] as const
    ).flatMap(([kind, tables]) => tables.map((t) => [t, kind]))
  );

export const ERASE_ACTIONS: readonly EraseAction[] = [
  'delete',
  'anonymise',
  'retain',
];
