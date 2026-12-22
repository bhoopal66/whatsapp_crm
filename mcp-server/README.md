# Taamul Connect MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server for
**[Taamul Connect](https://github.com/bhoopal66/whatsapp_crm)** — Taamul's
WhatsApp CRM. It lets MCP clients (Claude Desktop, Claude Code, Cursor,
and others) drive your CRM in natural language:

> "How many conversations are still open?"
> "Find the contact for +1 415 555 0123 and show the last few messages."
> "Draft and send an order-update template to Jane."

It's a thin wrapper over Taamul Connect's public [`/api/v1`](../docs/public-api.md)
REST API. All auth, scoping, and rate limiting are enforced by your
Taamul Connect instance — this server just exposes the API as MCP tools.

## Prerequisites

1. A running Taamul Connect instance (your own self-hosted deploy).
2. An API key: in the dashboard go to **Settings → API keys → New API
   key** and grant only the scopes you need. The key is shown once.

## Install & configure

The server reads two required environment variables and two optional
write guards:

| Variable                  | Required | Purpose                                                        |
| ------------------------- | -------- | -------------------------------------------------------------- |
| `TAAMUL_BASE_URL`          | yes      | Your instance URL, e.g. `https://crm.example.com`              |
| `TAAMUL_API_KEY`           | yes      | An API key from the dashboard                                  |
| `TAAMUL_ENABLE_WRITES`     | no       | `true` to expose contact writes + message sending             |
| `TAAMUL_ENABLE_BROADCASTS` | no       | `true` to expose mass broadcasts (needs `TAAMUL_ENABLE_WRITES`) |
| `TAAMUL_ALLOW_INSECURE_HTTP` | no     | `true` to allow a plain `http://` base URL on a private network you trust (`localhost` is always allowed) |

### Getting the server

The package is **not published to npm**, so `npx taamul-connect-mcp`
does not work. Use one of:

- the ready-built single file `plugins/taamul-sales/server/taamul-connect-mcp.mjs`
  (Node 22+, no install; rebuild it with `npm run bundle` here after
  changing `src/`; CI fails when it is out of date), or
- `npm ci && npm run build`, then `node dist/index.js`.

### Claude Desktop / Claude Code / Cursor

Add to your MCP client config (e.g. `claude_desktop_config.json`, or
`.mcp.json` for Claude Code):

```jsonc
{
  "mcpServers": {
    "Taamul Connect": {
      "command": "node",
      "args": ["/path/to/whatsapp_crm/plugins/taamul-sales/server/taamul-connect-mcp.mjs"],
      "env": {
        "TAAMUL_BASE_URL": "https://crm.example.com",
        "TAAMUL_API_KEY": "taamul_live_xxxxxxxxxxxxxxxxxxxxxxxx"
      }
    }
  }
}
```

That configuration is **read-only** — the safe default. To let the
assistant change data or send messages, add the write guards:

```jsonc
"env": {
  "TAAMUL_BASE_URL": "https://crm.example.com",
  "TAAMUL_API_KEY": "taamul_live_xxxxxxxxxxxxxxxxxxxxxxxx",
  "TAAMUL_ENABLE_WRITES": "true",
  "TAAMUL_ENABLE_BROADCASTS": "true"
}
```

## Tools

Read tools are always available. Write and broadcast tools appear only
when their guard is set.

| Tool                 | Group     | Scope needed         | What it does                                    |
| -------------------- | --------- | -------------------- | ----------------------------------------------- |
| `whoami`             | read      | _(any valid key)_    | Show the account + scopes the key carries       |
| `list_contacts`      | read      | `contacts:read`      | List/search contacts; filter by opt-out, lead source, creation time |
| `get_contact`        | read      | `contacts:read`      | Read one contact                                |
| `list_conversations` | read      | `conversations:read` | List conversations, filter by status, contact, assignee, chat tag, last message, unread |
| `get_conversation`   | read      | `conversations:read` | Read one conversation                           |
| `list_messages`      | read      | `messages:read`      | List a conversation's messages                  |
| `list_broadcasts`    | read      | `broadcasts:read` or `broadcasts:send` | List campaigns with their sent / delivered / read / replied / failed counts (never the recipients) |
| `get_broadcast`      | read      | `broadcasts:read` or `broadcasts:send` | Poll a broadcast's delivery status              |
| `list_pipelines`     | read      | `deals:read`         | List pipelines with their stages in order, each with its win probability |
| `list_deals`         | read      | `deals:read`         | List deals, filter by status/pipeline/stage/contact/owner, close-date range, time in stage (`stage_entered_before`), close time (`closed_since`) and forecast category |
| `get_deal`           | read      | `deals:read`         | Read one deal, stage and owner named            |
| `list_deal_contacts` | read      | `deals:read`         | The people on a deal and their roles (champion, decision maker, influencer, blocker, user, other) |
| `get_deal_qualification` | read  | `deals:read`         | A deal's checklist: budget, authority, need, timeline, eligibility, documents |
| `get_deal_history`   | read      | `deals:read`         | A deal's stage, status, close-date and value changes, oldest first |
| `list_activities`    | read      | `activities:read`    | Logged calls, meetings, WhatsApp exchanges and emails on deals and contacts; filter by deal, contact, kind, who logged it and when |
| `list_templates`     | read      | `templates:read`     | List message templates, sendable ones first, with their variables in send order |
| `list_calls`         | read      | `calls:read`         | List calls with customers: missed or answered, agent, outcome, links |
| `get_call`           | read      | `calls:read`         | Read one call, and whether its transcript is ready |
| `get_call_analysis`  | read*     | `calls:transcripts`  | Read a call's saved analysis; coaching only with `calls:coaching` (*each read is logged) |
| `get_call_transcript`| read*     | `calls:transcripts`  | Read a call's transcript (*each read is written to the call access log) |
| `list_chat_tags`     | read      | `conversations:read` | List the chat tags (with hints and sub-tags)    |
| `list_members`       | read      | `members:read`       | List the staff: names, roles, teams and their leaders |
| `list_cases`         | read      | `cases:read`         | Bank application cases the key's creator can open: stage, SLA, missing-document count |
| `get_case`           | read      | `cases:read`         | One case: outcome and which required documents are missing |
| `list_tasks`         | read      | `tasks:read`         | List follow-up tasks, filter by status/link/assignee and due time |
| `get_task`           | read      | `tasks:read`         | Read one follow-up task                         |
| `send_message`       | write     | `messages:send`      | Send a WhatsApp message (text/template/media), once per call |
| `create_contact`     | write     | `contacts:write`     | Create (find-or-create) a contact               |
| `update_contact`     | write     | `contacts:write`     | Update a contact's name, email or company       |
| `create_deal`        | write     | `deals:write`        | Open a deal (first stage by default, the chat's contact and agent); the same call after a timeout never creates a second one |
| `update_deal`        | write     | `deals:write`        | Change a deal's stage, status, value, close date, notes, owner, next step, loss reason or forecast category; `if_updated_at` refuses a stale write |
| `set_deal_contact`   | write     | `deals:write`        | Put a contact on a deal with a role, or change their role |
| `remove_deal_contact`| write     | `deals:write`        | Take a contact off a deal |
| `set_deal_qualification` | write | `deals:write`        | Set or clear criteria on a deal's checklist |
| `log_activity`       | write     | `activities:write`   | Log a call, meeting, WhatsApp exchange or email that already happened on a deal or contact |
| `delete_activity`    | write     | `activities:write`   | Remove an activity logged through the API (one a person logged is theirs) |
| `record_opt_out`     | write     | `contacts:opt_out`   | Record that a customer asked not to be messaged (one way; repeats are safe) |
| `set_chat_tag`       | write     | `conversations:tag`  | Set or clear a chat's tag and sub-tag (runs the chat tag automations); `expected_chat_tag_id` refuses a stale change |
| `assign_conversation`| write     | `conversations:assign` | Hand a chat to a team member or release it; `expected_assigned_to` refuses a stale change |
| `create_task`        | write     | `tasks:write`        | Create a follow-up task (notifies its assignee); the same call after a timeout never creates a second one |
| `update_task`        | write     | `tasks:write`        | Complete, cancel or reopen a task, or change its title, note, due time or assignee; `if_updated_at` refuses a stale change |
| `send_broadcast`     | broadcast | `broadcasts:send`    | Launch a template broadcast (requires `confirm`), optionally naming who gets the first replies (`reply_assignee_id`); the same call after a timeout never creates a second one |

## Safety model

Sending WhatsApp messages through an LLM is a real-world side effect, so
the server layers three guards:

1. **Read-only by default.** Write and broadcast tools are not even
   registered — the model can't see them — unless you opt in via
   `TAAMUL_ENABLE_WRITES` / `TAAMUL_ENABLE_BROADCASTS`.
2. **API-key scopes.** Whatever the guards allow, your Taamul Connect instance
   still enforces the key's scopes. A call without the right scope
   returns a clean `forbidden` error. Issue a read-only key for a
   read-only assistant.
3. **Explicit broadcast confirmation.** `send_broadcast` refuses to run
   unless called with `confirm: true`, and is marked `destructive` so
   compliant clients prompt the user first.

## Development

```bash
npm install
npm run build      # compile to dist/
npm run typecheck
npm start          # run the compiled server (needs the env vars)
```

Logs go to **stderr** — stdout is reserved for the MCP protocol.

## License

MIT — same as Taamul Connect.
