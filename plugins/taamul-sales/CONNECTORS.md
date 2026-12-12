# Connectors

The skills name tool **categories** ("the CRM", "the calendar", "call
transcripts"), not specific products, so any connector in a category
works. Every skill also works with nothing connected: upload an export
or paste notes, and it works from that.

## Taamul Connect: WhatsApp and the CRM of record

`taamul-connect` runs the `taamul-connect-mcp` server (this repo's
`mcp-server/`, shipped inside the plugin as one file,
`server/taamul-connect-mcp.mjs`, so it needs only Node 22 or later)
against your Taamul Connect instance.
It is the channel to customers and the record for contacts, chats,
pipelines, deals and follow-up tasks.

| Tool | Used for |
|---|---|
| `whoami` | Checking the connection and the key's scopes |
| `list_contacts`, `get_contact` | Finding the customer: name, number, company, lead source, opt-out |
| `list_conversations`, `get_conversation` | The customer's chats, with chat tag and status |
| `list_messages` | Chat history: who wrote last, the 24-hour window, the customer's language and words |
| `send_message` | Sending a WhatsApp text inside the window, or an approved template outside it (writes on, when you ask) |
| `create_contact`, `update_contact` | Adding or correcting a contact (writes on, when you ask) |
| `send_broadcast`, `get_broadcast` | A template to many customers, only when you ask and confirm |
| `list_templates` | The approved templates that can reach a customer outside the 24-hour window, with their variables in send order |
| `list_pipelines` | Pipelines and their stages in order |
| `list_deals`, `get_deal` | Deals: value, stage, close date, notes, contact, chat, and owner by name |
| `create_deal` | Opening a deal, in the first stage by default, after you see what it will be (writes on, `deals:write`) |
| `update_deal` | Changing a deal's stage, status, value, close date, notes or owner, after you see the before and after (writes on, `deals:write`) |
| `list_members` | The team roster: each person's user id, name, role, team and its leader, and the teams they lead, to find a rep or a leader's team by name (`members:read`) |
| `list_cases`, `get_case` | Bank application cases the key's creator can open: bank, product, amount, stage (Approved is open; Funded, Unfunded, Declined, Withdrawn, Closed end it), SLA, and which required documents are missing (`cases:read`) |
| `list_tasks`, `get_task` | Open and done follow-up tasks, by customer, chat, deal or person |
| `list_calls`, `get_call` | Phone calls: missed or answered, the agent, the outcome, the customer and chat (`calls:read`) |
| `get_call_analysis` | Taamul's saved sales analysis of a call (sentiment, pain points, competitors, next steps; coaching only with `calls:coaching`); each read is logged (`calls:transcripts`) |
| `get_call_transcript` | What was said on a call, for call-summary; each read is logged in Taamul's call access log (`calls:transcripts`) |
| `list_chat_tags` | The workspace's chat tags and when each applies, to suggest one for a chat |
| `record_opt_out` | Recording an opt-out when a customer clearly asked to stop, on your go-ahead; only an admin can undo it, in Taamul (writes on, `contacts:opt_out`) |
| `set_chat_tag` | Tagging the chats you pick after an inbox sweep; runs your chat tag automations (writes on, `conversations:tag`) |
| `assign_conversation` | Handing a chat to its owner when a lead is routed, after you agree (writes on, `conversations:assign`) |
| `create_task` | A follow-up task with a due time, assigned to the chat's agent by default (writes on, when you ask) |
| `update_task` | Marking a task done when a logged call or chat answers it, or changing its due time or assignee (writes on, after you agree) |

It needs `TAAMUL_BASE_URL` and `TAAMUL_API_KEY` in the environment;
`TAAMUL_ENABLE_WRITES=true` turns on the sending, deal, task and contact tools. See
`README.md`.

## Other categories

| Category | Included servers | Other options |
|---|---|---|
| Another CRM (only if you also keep deals there) | none by default | HubSpot, Salesforce, Pipedrive, Zoho CRM, or an uploaded export |
| Calendar | Google Calendar, Calendly, Microsoft 365 (Outlook calendar) | |
| Team chat (colleagues, not customers) | Slack, Microsoft 365 (Teams) | |
| Docs and knowledge base | Google Drive, Notion, Microsoft 365 (SharePoint) | Confluence, Box, Dropbox |
| Conversation intelligence | Fireflies, Gong | Zoom, Otter.ai, Fathom |
| Data enrichment | Apollo, ZoomInfo, Lusha | Clay, Crunchbase |

Email connectors are left out on purpose: this plugin does not read or
send customer email. Google Calendar and Google Drive are listed without
a URL; connect them in Claude's connector settings. Microsoft 365 needs
an admin to enable it first.

## Permissions

What a connector may do is set on the connector itself: allow, ask or
block for each tool. The skills never go beyond those settings.

For Taamul there are three locks:
- the API key's scopes;
- `TAAMUL_ENABLE_WRITES`;
- the per-tool setting.

Leave `send_message` on **ask** if you want to approve every message in
Claude as well as in the skill.
