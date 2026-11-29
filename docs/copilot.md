# Copilot

The Copilot is a chat for owners and admins, under **Reports → Copilot**.
You ask about the workspace in plain words ("who has waited longest for a
reply?", "which cases look stuck?", "what should the team do first
today?") and it answers from the CRM, read-only. It also remembers each
person's own way of working between conversations (how they like a
brief, which banks they focus on, lessons learned), so it gets faster
the more it is used.

It is a separate service in [`copilot/`](../copilot), built on
[eve](https://github.com/vercel/eve) with
[Supermemory](https://supermemory.ai) for memory, and it reads the CRM
only through the [public API](public-api.md), like the MCP server does.
The app never needs it: without it, the screen says it is not set up.

## What it can and cannot do

- **Reads:** contacts, company WhatsApp chats and their messages, a
  submitted case's group, and each bank's stages and required documents
  (exactly the GET operations in `copilot/agent/lib/taamul-spec.ts`).
- **Never writes.** Only those operations are offered to the model, and
  any other call is denied before it leaves the agent (asking for, say,
  `createContact` fails with "has no tool named"). eve's default shell,
  file, web and sub-agent tools are switched off. It cannot send a
  message, change a contact, move a case or start a broadcast; it drafts
  text for you to use.
- **Owners and admins only.** The API key is account-wide, so the
  Copilot sees what an admin sees. The screen's layout and every
  `/api/copilot/*` route check the role on the server.
- **Its own conversations.** A conversation belongs to the person who
  started it: the browser holds a handle sealed to that person and
  workspace, and the app refuses anyone else's (eve itself does not
  check who uses a session).

## How it fits together

```
browser ──/api/copilot/message, /api/copilot/stream──▶ app (Next.js)
                                                     │ signs a 10-minute token per call
                                                     ▼
                                              copilot/ (eve, Node 24)
                                    ┌────────────────┼────────────────┐
                                    ▼                ▼                ▼
                          Anthropic (model)   Supermemory     app /api/v1 (read-only key)
```

- The app signs an HS256 token with `COPILOT_JWT_SECRET` for every call:
  issuer = this app's origin (`NEXT_PUBLIC_SITE_URL`), audience
  `taamul-copilot`, subject `<workspace id>:<user id>`, role `owner` or
  `admin`. The browser never sees the token, the secret or the agent's
  address.
- The agent accepts only that token, only for the one workspace it
  serves (`TAAMUL_ACCOUNT_ID`, the API key's workspace), and only for an
  owner or admin.
- Memory is kept per person per workspace (eve's `byPrincipal`, keyed by
  the token's subject); the model can never pick another person's.

## Setting it up

You need Node 24 for the agent (the app itself stays on Node 22).

1. **Create an API key** in Settings → API keys with only
   `contacts:read`, `conversations:read`, `messages:read` and
   `submission_groups:read`.
2. **Pick a shared secret** of 32 characters or more, e.g.
   `openssl rand -base64 48`.
3. **Run the agent** (on its own host or container):

   ```bash
   cd copilot
   npm ci
   # TAAMUL_BASE_URL must be set for the build as well as at run time:
   # eve reads the CRM's address when it compiles the connection.
   export TAAMUL_BASE_URL=https://crm.example.com
   npm run build
   npm start          # listens on $PORT (default 3000)
   ```

   The Copilot has no shell, file or web tools (`defaultTools: false`),
   so it never opens a sandbox. Build where no Docker daemon is
   reachable (or with `DOCKER_HOST` pointing nowhere): otherwise
   `eve build` prepares a Docker sandbox it will never use, pulling a
   base image from ghcr.io.

   | Variable                 |                                                                                                                                                        |
   | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `TAAMUL_BASE_URL`        | The app's public origin. Must equal the app's `NEXT_PUBLIC_SITE_URL` (it is the token's issuer). https, or http only on localhost. Build and run time. |
   | `TAAMUL_ACCOUNT_ID`      | The workspace id the API key belongs to. Tokens for any other workspace are refused.                                                                   |
   | `TAAMUL_API_KEY`         | The read-only key from step 1.                                                                                                                         |
   | `COPILOT_JWT_SECRET`     | The secret from step 2.                                                                                                                                |
   | `ANTHROPIC_API_KEY`      | The model's key. Calls go to Anthropic directly, not through a gateway.                                                                                |
   | `COPILOT_MODEL`          | Optional: an Anthropic model id. Unset, eve's default Claude model.                                                                                    |
   | `SUPERMEMORY_API_KEY`    | Supermemory's key.                                                                                                                                     |
   | `COPILOT_MEMORY_CAPTURE` | Optional, off by default: `true` also saves whole conversations to memory (see Privacy).                                                               |
   | `PORT`                   | Optional listening port.                                                                                                                               |

4. **Point the app at it** and restart the app (no rebuild needed):

   | Variable             |                                                                                                    |
   | -------------------- | -------------------------------------------------------------------------------------------------- |
   | `COPILOT_URL`        | The agent's origin, e.g. `https://copilot.internal.example.com`. https, or http only on localhost. |
   | `COPILOT_JWT_SECRET` | The same secret.                                                                                   |

   `NEXT_PUBLIC_SITE_URL` must already be set (it is the issuer).

`GET <agent>/eve/v1/health` answers `{"ok":true,…}` when the agent is
up. If every answer fails with "AI Gateway received no credentials", the
`ANTHROPIC_API_KEY` is wrong: eve labels Anthropic's 401 that way even
though no gateway is used.

## Privacy

The Copilot sends what it reads from the CRM (which can include
customers' names, numbers and messages) to Anthropic to write its
answer. So:

- **Each message passes the workspace's AI transfer rule** (Settings →
  Privacy → Sending customer text to AI providers) with purpose
  `copilot`, destination `anthropic`: it is logged, and refused while the
  workspace requires a recorded legal basis and has none.
- **Memory holds no customer details by design.** The agent is
  instructed to remember only a person's preferences, decisions and
  lessons, never a customer's identity or message text, and automatic
  capture of whole conversations is **off** unless
  `COPILOT_MEMORY_CAPTURE=true`. With it on, Supermemory receives
  conversation text including what the CRM returned: treat Supermemory as
  a processor of customer data and record that in your legal basis
  before switching it on.
- If Supermemory cannot be reached, the Copilot answers without memory.
- Conversations are kept by the agent (eve's session store), not by the
  app; the app keeps nothing but the transfer log.

## Limits

- One agent serves one workspace. For several workspaces, run one agent
  per workspace, each with its own key and `TAAMUL_ACCOUNT_ID`; point
  each workspace's app at its own (the app reads one `COPILOT_URL`, so
  this suits one workspace per install).
- The CI does not build or test `copilot/`; run `npm test` and
  `npm run typecheck` there yourself (Node 24).
