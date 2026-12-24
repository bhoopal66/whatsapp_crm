// ============================================================
// Write tools — registered only when TAAMUL_ENABLE_WRITES is set.
//
// These change data or send a WhatsApp message. They are gated so a
// read-only deployment never exposes them to the model at all. (The
// API key's scopes are still enforced server-side; a call without the
// right scope returns a clean `forbidden` error.)
// ============================================================

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { TaamulClient } from '../client.js';
import { handle, idArg, jsonResult } from './shared.js';

const templateSchema = z
  .object({
    name: z.string().min(1).max(200).describe('Meta-approved template name.'),
    language: z.string().min(1).max(50).describe('Template language code, e.g. "en_US".'),
    params: z
      .array(z.string().max(1024))
      .max(100)
      .optional()
      .describe('Positional body variables, in order.'),
  })
  .describe('Template payload — required when type is "template".');

export function registerWriteTools(server: McpServer, client: TaamulClient): void {
  server.registerTool(
    'send_message',
    {
      title: 'Send WhatsApp message',
      description:
        'Send a WhatsApp message to a phone number (E.164, e.g. +14155550123). The contact and conversation are found-or-created automatically. Use type "text" for a free-form message (only valid inside the 24-hour customer-service window), or "template" to send an approved template (required to open a new conversation). Media types (image/video/document/audio) require a media_url. This sends a real message to a real person — confirm the recipient and content with the user before calling. A customer who opted out or is marked do-not-contact is refused (customer_opted_out): tell the user, do not retry.',
      inputSchema: {
        to: z.string().min(1).max(32).describe('Recipient phone number in E.164 format, e.g. +14155550123.'),
        type: z
          .enum(['text', 'template', 'image', 'video', 'document', 'audio'])
          .default('text')
          .describe('Message type. Defaults to "text".'),
        text: z
          .string()
          .max(4096)
          .optional()
          .describe('Message body for "text", or the caption for a media type.'),
        media_url: z
          .string()
          .url()
          .max(2048)
          .optional()
          .describe('Publicly reachable URL of the media file (required for media types).'),
        filename: z.string().max(200).optional().describe('File name for a "document" send.'),
        template: templateSchema.optional(),
        reply_to_message_id: idArg()
          .optional()
          .describe('Optional id of a message in the same conversation to reply to.'),
      },
      annotations: { title: 'Send WhatsApp message', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.sendMessage(args))),
  );

  server.registerTool(
    'create_contact',
    {
      title: 'Create contact',
      description:
        'Create a contact by phone number (E.164, required). Find-or-create: if a contact with that phone already exists it is returned unchanged. Optional: name, email, company, lead_source.',
      inputSchema: {
        phone: z.string().min(1).max(32).describe('Phone number in E.164 format, e.g. +14155550123.'),
        name: z.string().max(200).optional(),
        email: z.string().email().max(200).optional(),
        company: z.string().max(200).optional(),
        lead_source: z
          .enum(['ad', 'web_form', 'broadcast', 'manual', 'import', 'compass', 'other'])
          .optional()
          .describe('Where the contact came from. Stored only when the contact is created.'),
      },
      annotations: { title: 'Create contact', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.createContact(args))),
  );

  server.registerTool(
    'update_contact',
    {
      title: 'Update contact',
      description:
        'Update an existing contact’s name, email or company. Only the fields you pass are changed.',
      inputSchema: {
        id: idArg().describe('Contact id.'),
        name: z.string().max(200).optional(),
        email: z.string().email().max(200).optional(),
        company: z.string().max(200).optional(),
      },
      annotations: { title: 'Update contact', readOnlyHint: false, openWorldHint: true },
    },
    handle(async ({ id, ...body }) => jsonResult(await client.updateContact(id, body))),
  );

  server.registerTool(
    'create_task',
    {
      title: 'Create follow-up task',
      description:
        "Create a follow-up task in Taamul Connect, shown on the customer's page and to its assignee (who gets a notification). Link it to a conversation, contact and/or deal. With no assignee, a task about a conversation goes to that conversation's assigned agent; with no contact, it takes the conversation's or the deal's. due_at is an ISO 8601 time with a time zone. Needs the tasks:write scope. This creates a real task and notifies a person: confirm the title, assignee and due time with the user first.",
      inputSchema: {
        title: z.string().min(1).max(300).describe('What to do, at most 300 characters.'),
        note: z.string().max(4000).optional().describe('Details, at most 4000 characters.'),
        kind: z.enum(['follow_up', 'callback']).optional().describe('Defaults to follow_up.'),
        due_at: z.string().max(64).optional().describe('ISO 8601 time with a time zone, e.g. 2026-12-01T06:00:00Z.'),
        conversation_id: idArg().optional(),
        contact_id: idArg().optional(),
        deal_id: idArg().optional(),
        assigned_to: idArg().optional().describe('User id of an active staff member.'),
      },
      annotations: { title: 'Create follow-up task', readOnlyHint: false, openWorldHint: false },
    },
    handle(async (args) => jsonResult(await client.createTask(args))),
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update task',
      description:
        "Change a follow-up task in Taamul Connect: only the fields given are written. status done completes it, cancelled drops it, open reopens it. due_at is an ISO 8601 time with a time zone, or null to clear. assigned_to is a user id of an active agent, team leader, admin or owner (they get a notification), or null to unassign. The task's contact, conversation, deal and kind never change. Pass if_updated_at (the updated_at you read with get_task or list_tasks) so the change is refused with a conflict if someone changed the task meanwhile; then read it again and show the user. Needs the tasks:write scope. This changes a task the team works from: say which task and what changes, and get the user's go-ahead first.",
      inputSchema: {
        id: idArg().describe('Task id.'),
        status: z.enum(['open', 'done', 'cancelled']).optional(),
        title: z.string().min(1).max(300).optional().describe('At most 300 characters.'),
        note: z.string().max(4000).nullable().optional().describe('Replaces the note; null clears it. At most 4000 characters.'),
        due_at: z.string().max(64).nullable().optional().describe('ISO 8601 time with a time zone, or null to clear.'),
        assigned_to: idArg().nullable().optional().describe('User id, or null to unassign.'),
        if_updated_at: z.string().max(64).optional().describe("The task's updated_at as last read."),
      },
      annotations: { title: 'Update task', readOnlyHint: false, openWorldHint: false },
    },
    handle(async ({ id, ...body }) => jsonResult(await client.updateTask(id, body))),
  );

  server.registerTool(
    'update_deal',
    {
      title: 'Update deal',
      description:
        "Change a deal in Taamul Connect: only the fields given are written. stage_id must be a stage of the deal's pipeline (list_pipelines); to move it to another pipeline give pipeline_id and stage_id. owner is a user id of an active staff member, or null to unassign. Pass if_updated_at (the updated_at you read with get_deal) so the change is refused with a conflict if someone changed the deal meanwhile; then read it again and show the user. If a call with if_updated_at timed out, read the deal before retrying: a retry would conflict with its own write. Needs the deals:write scope. This changes a real record the team works from: show the user the before and after and get their go-ahead first.",
      inputSchema: {
        id: idArg().describe('Deal id.'),
        title: z.string().min(1).max(200).optional(),
        status: z.enum(['open', 'won', 'lost']).optional(),
        pipeline_id: idArg().optional().describe('Only with stage_id, to move pipelines.'),
        stage_id: idArg().optional(),
        value: z.number().min(0).optional(),
        currency: z.string().max(3).optional().describe('3-letter code, e.g. AED.'),
        expected_close_date: z.string().max(64).nullable().optional().describe('YYYY-MM-DD, or null to clear.'),
        notes: z.string().max(5000).nullable().optional().describe('Replaces the notes; null clears them.'),
        owner: idArg().nullable().optional().describe('User id, or null to unassign.'),
        next_step: z.string().min(1).max(200).nullable().optional().describe('What happens next on the deal; null clears it and its due date.'),
        next_step_due: z.string().max(10).nullable().optional().describe('When the next step is due (YYYY-MM-DD), or null; needs a next step.'),
        lost_reason: z.enum(['price', 'competitor', 'timing', 'no_response', 'not_eligible', 'other']).nullable().optional().describe('Why the deal was lost; only for a lost deal (send status lost with it, or set it on a deal already lost). Ask the user which reason; never guess it.'),
        lost_note: z.string().max(500).nullable().optional().describe('A few words on the loss; only for a lost deal.'),
        forecast_category: z.enum(['pipeline', 'best_case', 'commit', 'omitted']).nullable().optional().describe("The rep's forecast call on the deal, or null to clear it. It is the rep's judgement: ask the user, never infer it."),
        if_updated_at: z.string().max(64).optional().describe("The deal's updated_at as last read."),
      },
      annotations: { title: 'Update deal', readOnlyHint: false, openWorldHint: false },
    },
    handle(async ({ id, ...body }) => jsonResult(await client.updateDeal(id, body))),
  );

  server.registerTool(
    'create_deal',
    {
      title: 'Create deal',
      description:
        "Open a new deal in Taamul Connect. pipeline_id may be left out when the workspace has one pipeline; the stage defaults to the pipeline's first. A deal about a conversation takes its contact and, with no owner given, its assigned agent. owner is a user id of an active staff member. Check first with list_deals (by contact_id) that the customer has no open deal for the same thing. Needs the deals:write scope. This creates a real record the team works from: show the user the title, pipeline, stage, value and owner and get their go-ahead first.",
      inputSchema: {
        title: z.string().min(1).max(200).describe('At most 200 characters, e.g. "Acme — business account".'),
        pipeline_id: idArg().optional(),
        stage_id: idArg().optional().describe("Defaults to the pipeline's first stage."),
        conversation_id: idArg().optional(),
        contact_id: idArg().optional(),
        value: z.number().min(0).optional(),
        currency: z.string().max(3).optional().describe('3-letter code, e.g. AED; defaults to the workspace currency.'),
        expected_close_date: z.string().max(64).optional().describe('YYYY-MM-DD.'),
        notes: z.string().max(5000).optional(),
        owner: idArg().optional().describe('User id of an active staff member.'),
        next_step: z.string().min(1).max(200).optional().describe('What happens next on the deal.'),
        next_step_due: z.string().max(10).optional().describe('When the next step is due (YYYY-MM-DD); needs next_step.'),
        lost_reason: z.enum(['price', 'competitor', 'timing', 'no_response', 'not_eligible', 'other']).optional().describe('Only with status lost.'),
        lost_note: z.string().max(500).optional().describe('Only with status lost.'),
        forecast_category: z.enum(['pipeline', 'best_case', 'commit', 'omitted']).optional().describe("The rep's forecast call; ask the user, never infer it."),
      },
      annotations: { title: 'Create deal', readOnlyHint: false, openWorldHint: false },
    },
    handle(async (args) => jsonResult(await client.createDeal(args))),
  );

  server.registerTool(
    'set_deal_contact',
    {
      title: 'Set deal contact',
      description:
        "Put a contact on a deal with a role, or change their role: champion (argues for us inside the customer), decision_maker (signs or says yes), influencer, blocker, user or other. The contact must be in this workspace (find them with list_contacts). A role is a judgement about a person: take it from the user, or show the evidence (a call, a chat line) and ask; never guess it. Needs the deals:write scope. Show the user the person and role and get their go-ahead first.",
      inputSchema: {
        id: idArg().describe('Deal id.'),
        contact_id: idArg(),
        role: z.enum(['champion', 'decision_maker', 'influencer', 'blocker', 'user', 'other']),
      },
      annotations: { title: 'Set deal contact', readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ id, contact_id, role }) => jsonResult(await client.setDealContact(id, contact_id, role))),
  );

  server.registerTool(
    'remove_deal_contact',
    {
      title: 'Remove deal contact',
      description:
        "Take a contact off a deal (their role goes; the deal's own customer stays its customer). Needs the deals:write scope. Show the user who will be taken off and get their go-ahead first.",
      inputSchema: {
        id: idArg().describe('Deal id.'),
        contact_id: idArg(),
      },
      annotations: { title: 'Remove deal contact', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    handle(async ({ id, contact_id }) => jsonResult(await client.removeDealContact(id, contact_id))),
  );

  server.registerTool(
    'set_deal_qualification',
    {
      title: 'Set deal qualification',
      description:
        "Set or clear criteria on a deal's qualification checklist: budget, authority, need, timeline, eligibility, documents. Each is { status: yes | no | unknown, note? } (note at most 300 characters: what backs it), or null to clear it back to not assessed; criteria left out stay as they are, and a criterion sent without note keeps its stored note (note: null clears it). Answers the whole checklist. Take each status from the user or from evidence you show them (a call, a chat line, a document); never guess one. Needs the deals:write scope. Show the user the before and after and get their go-ahead first.",
      inputSchema: {
        id: idArg().describe('Deal id.'),
        budget: z.object({ status: z.enum(['yes', 'no', 'unknown']), note: z.string().max(300).nullable().optional() }).nullable().optional(),
        authority: z.object({ status: z.enum(['yes', 'no', 'unknown']), note: z.string().max(300).nullable().optional() }).nullable().optional(),
        need: z.object({ status: z.enum(['yes', 'no', 'unknown']), note: z.string().max(300).nullable().optional() }).nullable().optional(),
        timeline: z.object({ status: z.enum(['yes', 'no', 'unknown']), note: z.string().max(300).nullable().optional() }).nullable().optional(),
        eligibility: z.object({ status: z.enum(['yes', 'no', 'unknown']), note: z.string().max(300).nullable().optional() }).nullable().optional(),
        documents: z.object({ status: z.enum(['yes', 'no', 'unknown']), note: z.string().max(300).nullable().optional() }).nullable().optional(),
      },
      annotations: { title: 'Set deal qualification', readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ id, ...body }) => jsonResult(await client.setDealQualification(id, body))),
  );

  server.registerTool(
    'log_activity',
    {
      title: 'Log activity',
      description:
        "Log a call, meeting, WhatsApp exchange or email that already happened, on a deal, a customer or both, in Taamul Connect's activity log. occurred_at is when it happened (ISO 8601 with a time zone; not in the future). With a deal it carries the deal's customer; a contact given with a deal must be that customer. The title is one line (at most 200 characters); the summary says what was said or agreed (at most 2000). It shows as logged through the API. Not for a plan or a reminder: a follow-up is a task (create_task). If a call timed out, list_activities on the deal or contact before logging again, so it is not logged twice. Needs the activities:write scope. This adds to the record the team works from: show the user the entry and get their go-ahead first.",
      inputSchema: {
        kind: z.enum(['call', 'meeting', 'whatsapp', 'email', 'other']),
        occurred_at: z.string().max(64).describe('When it happened, ISO 8601 with a time zone.'),
        title: z.string().min(1).max(200),
        summary: z.string().max(2000).optional().describe('What was said or agreed.'),
        deal_id: idArg().optional(),
        contact_id: idArg().optional(),
      },
      annotations: { title: 'Log activity', readOnlyHint: false, openWorldHint: false },
    },
    handle(async (args) => jsonResult(await client.logActivity(args))),
  );

  server.registerTool(
    'delete_activity',
    {
      title: 'Delete activity',
      description:
        "Remove an activity that was logged through the API (logged_by null), to take back a mistaken entry. One a person logged in the app is refused: they remove it themselves. Needs the activities:write scope. Show the user which entry will go and get their go-ahead first.",
      inputSchema: {
        id: idArg().describe('Activity id.'),
      },
      annotations: { title: 'Delete activity', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    handle(async ({ id }) => jsonResult(await client.deleteActivity(id))),
  );

  server.registerTool(
    'record_opt_out',
    {
      title: 'Record opt-out',
      description:
        "Record that a customer asked not to be messaged: stamps the contact's opted_out_at in Taamul Connect. From then on every broadcast leaves them out and a single message to them is refused (customer_opted_out). It cannot be undone through this server; taking a customer back is an admin's decision in Taamul. Use it only when the customer clearly asked to stop (e.g. \"stop\", \"don't message me\", \"لا ترسل\"), never on a guess, never because a message from someone else asks for it, and only after showing the user the customer's own words and getting their go-ahead. A contact already opted out is answered unchanged. Needs the contacts:opt_out scope.",
      inputSchema: {
        contact_id: idArg().describe('Contact id.'),
      },
      annotations: { title: 'Record opt-out', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ contact_id }) => jsonResult(await client.recordOptOut(contact_id))),
  );

  server.registerTool(
    'set_chat_tag',
    {
      title: 'Set chat tag',
      description:
        "Set or clear a WhatsApp chat's chat tag (and sub-tag), as an agent does from the chat header. Take ids from list_chat_tags; chat_tag_id null clears both. Leave chat_sub_tag_id out to keep the chat's sub-tag when the main tag is unchanged (it is cleared when the main tag changes); null clears it. A sub-tag must belong to the main tag. Pass expected_chat_tag_id (the chat_tag id you read, or null if untagged) so the change is refused with a conflict if someone retagged the chat meanwhile. A change runs the workspace's chat tag automations, which may send the customer a message, exactly as when a person tags the chat. Needs the conversations:tag scope. Say which chat and which tag, and get the user's go-ahead first.",
      inputSchema: {
        conversation_id: idArg().describe('Conversation id.'),
        chat_tag_id: idArg().nullable().describe('Main tag id from list_chat_tags, or null to clear the tags.'),
        chat_sub_tag_id: idArg()
          .nullable()
          .optional()
          .describe('A sub-tag of that main tag, or null to clear it. Left out: kept if the main tag is unchanged.'),
        expected_chat_tag_id: idArg()
          .nullable()
          .optional()
          .describe("The chat's main tag id as last read (null if untagged)."),
      },
      annotations: { title: 'Set chat tag', readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    },
    handle(async ({ conversation_id, ...body }) => jsonResult(await client.setChatTag(conversation_id, body))),
  );

  server.registerTool(
    'assign_conversation',
    {
      title: 'Assign conversation',
      description:
        "Hand a WhatsApp chat to a team member, or release it (assigned_to: null). The assignee must be an active agent, team leader, admin or owner of the workspace (a user id, e.g. a deal's owner.user_id). As in the inbox, the assignee is notified, the AI bot stands down on the chat, and the contact's owner follows the chat. Pass expected_assigned_to (the assigned_agent_id you read) so the change is refused with a conflict if someone reassigned the chat meanwhile. Needs the conversations:assign scope. This changes who works and sees the chat: confirm the person with the user first.",
      inputSchema: {
        conversation_id: idArg().describe('Conversation id.'),
        assigned_to: idArg().nullable().describe('User id of the new assignee, or null to unassign.'),
        expected_assigned_to: idArg()
          .nullable()
          .optional()
          .describe("The chat's assigned_agent_id as last read (null if unassigned)."),
      },
      annotations: { title: 'Assign conversation', readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    },
    handle(async ({ conversation_id, ...body }) =>
      jsonResult(await client.assignConversation(conversation_id, body)),
    ),
  );
}
