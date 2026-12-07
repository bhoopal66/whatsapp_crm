### Copilot (`copilot/`, `lib/copilot/*`, `/api/copilot/*`)

`docs/copilot.md` is the contract. A separate eve service (Node 24, its
own package like `mcp-server/`; CI never builds it) that reads the CRM
through `/api/v1` with a read-only key; the app is only a proxy.

- **Read-only, twice over.** `READ_OPERATIONS` (all GET) is the
  connection's allow list, and its approval denies anything else. A v1
  change that renames one of those operations breaks the Copilot.
- **`defaultTools: false` stays** (`agent/lib/agent.test.ts`): eve's
  default bash, files, web fetch/search and sub-agents would let text in
  a customer's message reach the network. Add no tool that writes.
- **Owners and admins only**: `/reports/copilot` sits behind
  `AdminOnlyLayout`, and both routes `requireRole('admin')` first. The
  key is account-wide, so never open it to a lower role.
- **The app mints every token** (`token.ts`, HS256, 10 minutes, iss =
  `NEXT_PUBLIC_SITE_URL`'s origin, aud `taamul-copilot`, sub
  `<workspace>:<user>`, role). The agent (`channels/eve.ts`) checks the
  same claims and that the workspace is `TAAMUL_ACCOUNT_ID`. eve names the
  principal `<iss>:<sub>`: `parsePrincipal` strips the issuer. Change the
  claims in both.
- **eve has no per-session access list**, so the browser holds
  `sealSession`'s handle (HMAC over workspace, user, session id) and the
  proxy refuses any handle not sealed for the caller. Never accept a raw
  session id from the browser.
- **Each message calls `assertAiTransfer`** (purpose `copilot`,
  destination `anthropic`) before reaching the agent; 451 when refused.
- **Memory**: `byPrincipal`, capture off unless
  `COPILOT_MEMORY_CAPTURE=true`; the instructions forbid customer
  details in memory.
- The browser folds the NDJSON stream with `lib/copilot/stream.ts`
  (pure, tested); every stored line (facts or progress) counts toward the
  `startIndex` a reconnect resumes from.
- Three bounds on the app's side: a send to the agent times out after
  30 s (504), one stream response ends cleanly at a line boundary after
  15 min (`boundedLines`; the browser resumes from `nextIndex`), and
  messages are limited to 20 a minute per person (`copilotMessage`).
