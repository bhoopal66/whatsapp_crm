# Taamul Connect

Taamul's WhatsApp-first CRM. One self-hosted app for the sales floor, bank
case processing, HR recruiting, phone calls, meetings and team chat, built on
**Next.js 16** and **Supabase** (Postgres, Auth, Storage, Realtime), with
row-level security deciding who sees what.

- **Every conversation in one place**: company WhatsApp numbers (Meta Cloud API,
  Whapi, OpenWA), staff members' own phones, WhatsApp groups and bank
  submission groups, with the same composer and media everywhere.
- **Work, not just chat**: contacts, pipelines and deals, tasks and reminders,
  cases from the submission tracker, a case desk for documents, HR workflows,
  calls from the PBX, meetings and calendar.
- **Safe by default**: owner → admin → team leader → agent → viewer → bank guest
  roles enforced in the database, per-chat access to customer files, number
  ban-risk protection, supervised AI only, and a privacy (PDPL) data map.

> Current state of the product is in [`CHANGELOG.md`](CHANGELOG.md); every
> module has its own guide under [`docs/`](docs).

---

## Contents

- [Features](#features)
- [How it is built](#how-it-is-built)
- [Repository layout](#repository-layout)
- [Development](#development)
- [Running in production](#running-in-production)
- [Documentation](#documentation)
- [Contributing, security, license](#contributing-security-license)

---

## Features

### WhatsApp inbox

- **My chats** and **Team** (My chats: the chats assigned to you; Team: a
  team leader's team, an owner's or admin's whole workspace), split by
  department where a department has its own inbox.
- **Several numbers at once**, on three providers: Meta Cloud API (templates,
  24-hour window), Whapi and OpenWA (phone-linked numbers, self-hosted
  gateway). A per-chat number switcher and a predicted sending number.
- Text, **photos, videos, documents, stickers, locations, contact cards**;
  one-tap **voice notes** (record, listen first, send) and a shared voice
  library. Received files are kept in the app's own storage (up to 100 MB)
  so they keep opening after the provider's link expires.
- Templates with variables and headers, interactive buttons and lists,
  quick replies (`/` shortcuts), quoted replies, reactions, forwarding.
- Internal **notes**, **chat tags** with sub-tags, per-chat **drafts**,
  reminders, **saved views**, automatic **assignment rotation**, response-time
  tracking, CSAT surveys, a recycle bin, Arabic translation.
- A supervised **Assistant** panel (drafts and actions wait for a person).

### Personal WhatsApp numbers

- An admin lets chosen staff (typically HR and recruiters) **link their own
  phone** by scanning a QR code.
- Each contact gets a **personal chat**, visible only to that person, their
  team leader and admins; bots, broadcasts and the public API never touch it.
- The phone's **chat history is imported** once, and the files of the newest
  messages of each chat are fetched back in the background; messages and
  files **sent from the phone** appear in the app as they happen.
- A pulsing **"WhatsApp disconnected"** alert in the top bar opens the rescan
  popup when the phone's link drops. Outreach limits for company numbers do
  not apply to personal numbers.

### WhatsApp groups and submission groups

- **WhatsApp groups** on company numbers in an inbox-style view: files, voice
  notes and quick replies in the composer, adding people (with consent and
  daily caps), managers, a group wall, group documents filed for the desk.
- **Submission groups** for bank cases: one group per submission with the
  customer, staff and bank coordinators, a welcome message, tracker updates
  posted into the group, invite links with join tracking, a close hold and an
  audited **archive** after the group ends.

### Contacts, pipelines and tasks

- Contacts with owners and assignees, fuzzy and phone-digit search, sorting
  by owner, assignee and last activity, opt-out, contact cards.
- A customer page with every chat, case, call and **customer document**;
  documents are copied to the office NAS, named by their detected type
  (trade licence, Emirates ID, passport, bank statement, …).
- **Pipelines and deals** for everyone (visibility follows the deal owner),
  "Interested" tag → New Lead deal, deal rooms with partner banks.
- **Tasks and reminders** created by people and by the system (calls,
  journeys, automations, the public API), shown on the customer page, the
  calls view, chat cards and **My worklist** ("waiting", "gone quiet").

### Cases and the case desk

- Cases arrive from **Taamul Compass** (the submission tracker), with company
  and contact names, tracker status, stages and SLA hooks.
- The **case desk**: an upload tray and sorting queue for documents, Jev's
  suggestions with precision-checked bands, a documents board with source and
  expiry flags, a **Ready check** with coordinator sign-off, review requests,
  daily digests and CSAT after approval.
- Bank coordinators see and act on their banks' cases only.

### HR

- **Departments** (sales, HR, IT, accounts): HR chats land in an HR inbox and
  restricted departments stay out of sales areas.
- Recruitment **workflows** with stages and topics, rules that create tasks,
  interview reminders, HR agents and **automated messages**, an HR panel in the
  chat, and **HR-only templates** (names starting `hr_` are shown to HR staff
  only, and HR staff see only those).

### Calls

- **Yeastar PBX**: click-to-call, a floating call window with notes, customer
  and history tabs, call-back reminders, recordings with speed controls,
  transcripts and a call Assistant, call reports, call reviewers.

### Meetings and calendar

- Video **meetings** in the app (in-page room, pop-out window, background
  blur, recording, host tools, attendance), a Google Meet **note taker**,
  a **calendar** with invites (whole teams at once), and web push.

### Team chat

- Channels, DMs and threads with voice notes, files, quotes, typing and
  seen-by, pins and saved items, moderation and export, restricted channels,
  per-role DM rules, and deal rooms shared with bank guests.

### Automation and outreach

- **Broadcasts** with audience slices and spreadsheet audiences, **flows**,
  **automations** (including time-based ones), the **journey bot**, a public
  **web form**, and signed **outbound webhooks**.

### AI

- AI replies by tier, approved answers, **smart insights** (Jev), reminder
  suggestions, a **second brain**, CRM memory and an encrypted vault, and the
  **Copilot** for owners and admins. Every AI path is supervised (no AI sends
  to a customer on its own), off until an admin enables it, and checked
  against the privacy rules before data leaves the server.

### Team activity and number safety

- A ban-risk monitor per person and per number, **hard restrictions** on
  company numbers (daily caps with warm-up, chase limits, quiet hours,
  bursts), one-time unlocks, **My activity** for each agent, and alerts.

### Administration, security and privacy

- Roles from owner to bank guest, **several workspaces** per login, member
  management (no self-signup; invitations by link), deactivation clean-up.
- **Row-level security** on every table; customer files are private and open
  only for people who can see the chat they came from; an enforced Content
  Security Policy, rate limits and signed webhooks.
- A **PDPL data map** of every table, erase and export, retention jobs,
  health and readiness checks, metrics, and nightly backups.

### Integrations

- A versioned **public API** (`/api/v1`, scoped API keys) and an **MCP
  server** (`mcp-server/`) on top of it, the Compass and OpenDesk sales
  webhooks, and a **Claude plugin** for the sales team (`plugins/taamul-sales`).

### Languages

- English, Arabic (right-to-left) and Korean, chosen per person.

---

## How it is built

| Layer           | What                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------- |
| App             | Next.js 16 (App Router), React 19, TypeScript, Tailwind 4, shadcn/ui (base-ui), next-intl |
| Data            | Supabase: Postgres with row-level security, Auth, Storage, Realtime                       |
| WhatsApp        | Meta Cloud API, Whapi, and a self-hosted OpenWA gateway                                   |
| Phone           | Yeastar PBX (Linkus SDK, call events, recordings)                                         |
| Background work | Cron endpoints (`x-cron-secret`), Next `after()` work, a NAS copier service               |
| Tests           | Vitest (about 23,000 tests), plus a SQL verify file per migration run in CI               |

Rules worth knowing before changing anything:

- **The database decides access.** Every row belongs to an account and RLS
  enforces it; the UI only mirrors those rules.
- **Migrations** live in `supabase/migrations/NNN_*.sql`, are re-runnable and
  are applied by hand (with a backup first); each one has a verify file under
  `supabase/ci/` that CI replays on a clean database.
- The per-module rules for contributors and coding agents are in
  [`CLAUDE.md`](CLAUDE.md) and [`docs/agents/`](docs/agents).

---

## Repository layout

```
src/app/(dashboard)   the signed-in app (inbox, contacts, cases, desk, calls, …)
src/app/api           internal API routes; src/app/api/v1 is the public API
src/lib               domain logic, mostly pure and unit-tested
src/components        UI components (shadcn/ui under components/ui)
supabase/migrations   numbered SQL migrations
supabase/ci           verify files and CI fixtures for the migrations
messages              translations (en, ar, ko)
docs                  module guides; docs/agents holds the contributor rules
mcp-server            MCP server package (taamul-connect-mcp)
copilot               the Copilot agent service
plugins               Claude plugin for the sales team
scripts               operational scripts (migrations, repairs, PBX, workers)
```

---

## Development

Requirements: **Node.js 22+**, npm, and a Supabase project (the self-hosted
Docker stack or the Supabase CLI).

```bash
cp .env.local.example .env.local   # fill in Supabase URL/keys, ENCRYPTION_KEY, …
npm install
scripts/apply-migrations.sh         # apply supabase/migrations to your database
npm run dev                         # http://localhost:3000
```

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # ESLint
npm test            # Vitest, all tests
npx vitest run src/lib/flows/engine.test.ts   # one file
```

`mcp-server/` and `copilot/` are separate packages:
`npm --prefix mcp-server run typecheck`, `npm --prefix copilot test`.

There is no self-signup: owners and admins add people from
**Settings → Members**, or share an invitation link.

---

## Running in production

Taamul Connect runs on Taamul's own server:

- The app is a Next.js **standalone build** behind nginx, run by systemd;
  Supabase runs in Docker next to it, and so does the OpenWA gateway.
- Releases are built **outside** the live tree, smoke-tested on a spare port,
  then swapped in atomically; migrations are applied before the swap, after
  a backup, and every release keeps a rollback copy of the previous build.
- See [`docs/docker.md`](docs/docker.md) (deployment),
  [`docs/monitoring.md`](docs/monitoring.md) (health, metrics, alerts) and
  [`docs/security.md`](docs/security.md).

---

## Documentation

| Area                | Guides                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WhatsApp            | [Meta Cloud API](docs/meta-cloud-api.md), [Whapi](docs/whapi.md), [OpenWA and personal numbers](docs/openwa.md), [WhatsApp groups](docs/whatsapp-groups.md), [submission groups](docs/submission-groups.md), [voice library](docs/voice-library.md), [chat notes](docs/chat-notes.md), [Meta restriction runbook](docs/runbook-meta-restriction.md) |
| Customers and sales | [workspaces](docs/workspaces.md), [tasks](docs/tasks.md), [customer documents](docs/customer-documents.md), [coordinators](docs/coordinators.md), [Taamul sales (OpenDesk)](docs/taamul-sales.md), [web form](docs/web-form.md), [funnel report](docs/funnel-report.md), [chat tag report](docs/chat-tag-report.md), [recycle bin](docs/recycle.md) |
| Cases               | [cases](docs/cases.md), [case desk](docs/case-desk.md), [case CSAT](docs/case-csat.md), [Compass](docs/compass.md)                                                                                                                                                                                                                                  |
| HR and teams        | [departments](docs/departments.md), [HR workflows](docs/hr-workflows.md), [team activity](docs/team-activity.md), [team chat](docs/internal-chat.md)                                                                                                                                                                                                |
| Calls and meetings  | [Yeastar PBX](docs/yeastar.md), [call transcripts](docs/call-transcripts.md), [meetings](docs/meetings.md), [note taker](docs/notetaker.md), [calendar](docs/calendar.md), [web push](docs/push.md)                                                                                                                                                 |
| Automation          | [campaign journeys](docs/campaign-journeys.md), [journey bot](docs/journey-bot.md)                                                                                                                                                                                                                                                                  |
| AI                  | [AI agent](docs/ai-agent.md), [assistant safety](docs/assistant-safety.md), [smart insights (Jev)](docs/jev-insights.md), [TypeSafe](docs/typesafe.md), [second brain](docs/second-brain.md), [memory and vault](docs/memory-and-vault.md), [Copilot](docs/copilot.md)                                                                              |
| Platform            | [public API](docs/public-api.md), [MCP server](docs/mcp.md), [languages](docs/languages.md), [privacy](docs/privacy.md), [security](docs/security.md), [monitoring](docs/monitoring.md), [deployment](docs/docker.md)                                                                                                                               |

---

## Contributing, security, license

- How changes are made, checked and released: [`CONTRIBUTING.md`](CONTRIBUTING.md).
- Report security issues privately: [`.github/SECURITY.md`](.github/SECURITY.md).
- License: MIT, see [`LICENSE`](LICENSE).
- Third-party code is credited where it lives (for example the Tremor chart
  components and the Anthropic sales plugin the Claude plugin adapts).
