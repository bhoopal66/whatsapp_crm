# MCP server

Taamul Connect ships a [Model Context Protocol](https://modelcontextprotocol.io)
server so you can drive your CRM from AI assistants — Claude Desktop,
Claude Code, Cursor, and any other MCP client — in natural language:

> "How many conversations are still open today?"
> "Show the last five messages with +1 415 555 0123."
> "Send the `order_update` template to that contact."

It lives in [`mcp-server/`](../mcp-server) (package name
`taamul-connect-mcp`; **not published to npm**, so `npx taamul-connect-mcp`
does not work). Under the hood
it's a thin wrapper over the [public API](./public-api.md), so every
request is authenticated and scoped by your instance exactly like any
other API call.

## Quick start

1. Create an API key in the dashboard: **Settings → Integrations → API keys**. Grant
   only the scopes your assistant needs (a read-only assistant only
   needs the `*:read` scopes).
2. Get the server. Either:
   - use the ready-built single file
     `plugins/taamul-sales/server/taamul-connect-mcp.mjs` from this
     repository (Node 22 or later, nothing to install), or
   - build it: `npm --prefix mcp-server ci && npm --prefix mcp-server run build`,
     then run `mcp-server/dist/index.js`.

   The [sales plugin](../plugins/taamul-sales/README.md) already runs the
   single file for you.
3. Add the server to your MCP client config:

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

That's **read-only** — the safe default. To let the assistant change
data or send messages, add `"TAAMUL_ENABLE_WRITES": "true"` (and
`"TAAMUL_ENABLE_BROADCASTS": "true"` for mass sends) to `env`.

`TAAMUL_BASE_URL` must be `https://` (the API key travels in every
request). Plain `http://` is accepted only for `localhost`, `127.0.0.1`
and `[::1]`, or with `"TAAMUL_ALLOW_INSECURE_HTTP": "true"` for a
private network you trust. A URL with a username, password, query or
fragment is refused.

## What it exposes

- **Reads (always on):** `whoami`, contacts (list/get), conversations
  (list/get, each with its chat tag and sub-tag), messages (list),
  broadcast campaigns and their counts (`list_broadcasts`, `get_broadcast`), phone calls, their transcripts and saved analyses (each read is logged), chat tags, pipelines with their stages, deals (list/get, with when each entered its stage and was closed, and each deal's change history),
  follow-up tasks (list/get), message templates (list), the team roster (`list_members`) and
  bank application cases (`list_cases`, `get_case`: read as the key's creator, only the cases they can open; stage, outcome and missing documents, never notes or files).
- **Writes (opt-in):** send a message, assign or tag a chat, record a customer's opt-out, create or update a deal, create, complete or change a follow-up task, create/update a contact (name,
  email, company, and an optional `lead_source` on create). Contact tags are retired, so the contact tools no
  longer take or filter by tags.
- **Broadcasts (opt-in):** launch a template broadcast — requires an
  explicit `confirm` and is marked destructive. It can name the staff
  member each recipient's first reply goes to (`reply_assignee_id`,
  from `list_members`). Contacts who opted out
  of messages or are marked do-not-contact are skipped; a single send to
  one is refused (`customer_opted_out`).

## Safety

Because sending WhatsApp messages is a real side effect, the server is
**read-only until you opt in**, layered on top of the API key's own
scopes. Give an assistant a read-only key and read-only config and it
physically cannot send anything. See the
[server README](../mcp-server/README.md) for the full tool list and
safety model.

## Sales plugin for Claude

`plugins/taamul-sales/` is a Claude Code / Cowork plugin built on this
server: Anthropic's sales plugin, adapted so every customer email is a
WhatsApp message through Taamul Connect. It covers:
- the 24-hour window and templates;
- opt-out;
- short messages, sent only when you ask.

Install it with:

```bash
claude plugin marketplace add bhoopal66/whatsapp_crm
claude plugin install taamul-sales@taamul
```

and set `TAAMUL_BASE_URL`, `TAAMUL_API_KEY` (and
`TAAMUL_ENABLE_WRITES=true` to send). See
[its README](../plugins/taamul-sales/README.md).

