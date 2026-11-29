# Taamul Connect Copilot

The read-only workspace Copilot behind **Reports → Copilot**: an
[eve](https://github.com/vercel/eve) agent on Anthropic, with
per-person memory in [Supermemory](https://supermemory.ai), reading the
CRM through its public API.

Setup, environment variables and privacy: [docs/copilot.md](../docs/copilot.md).

```bash
npm ci
npm test            # node:test, Node 24
npm run typecheck
TAAMUL_BASE_URL=https://crm.example.com npm run build
npm start
```

Layout:

- `agent/agent.ts`: the model (Anthropic, direct).
- `agent/instructions.md`: what it does, what it never does, memory rules.
- `agent/channels/eve.ts`: who may talk to it (the app's HS256 token).
- `agent/connections/taamul.ts`: the CRM, read-only operations only.
- `agent/memory/supermemory.ts`: memory per person, capture off by default.
- `agent/lib/`: config parsing and the CRM's read-only OpenAPI spec.

This package is separate from the app: the root scripts and CI never
build, lint or test it.
