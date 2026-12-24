# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Commands

```bash
npm run dev            # Next dev server on :3000
npm run build          # Production build (also typechecks)
npm run typecheck      # tsc --noEmit — fastest correctness pass
npm run lint           # ESLint (eslint-config-next flat config)
npm test               # vitest run (node env, ~2 min, ~5,000 tests, ~350 files)
npm run test:watch
```

Single test file / case:

```bash
npx vitest run src/lib/flows/engine.test.ts
npx vitest run src/lib/whatsapp/send-message.test.ts -t 'retries'
```

CI (`.github/workflows/ci.yml`) runs **lint → typecheck → test → build**
on every PR. It does *not* run `format:check`.

- **Don't run `npm run format`.** It is `prettier --write .` and the
  tree has never been fully formatted — a repo-wide run rewrites ~360
  files and buries your diff. Format only what you touched:
  `npx prettier --write <path>`.
- **Lint is a gate.** As of 2026-12-07 the tree lints with 0 errors and 0
  warnings, and `npm run lint` fails on a warning (`--max-warnings=0`), so
  anything it reports is yours: fix it in code, not with a disable. Don't use
  `git stash` to compare against a clean tree — worktrees share one stash
  stack; set your change aside as a patch file instead.
- **The test environment is `node`, with no jsdom.** `*.test.tsx` files
  are included, but they can't mount components: they either render
  server-side (`renderToStaticMarkup`, see
  `components/ui/dropdown-menu-group-label.test.tsx`) or mock the module
  boundary and assert control flow (`components/auth/admin-only-layout.test.tsx`).
  Logic that needs a real DOM belongs in `lib/` behind a pure function.

`ENCRYPTION_KEY` is read at module load by `lib/whatsapp/encryption.ts`;
`vitest.config.ts` injects a dummy one, and CI sets the same value plus
dummy `NEXT_PUBLIC_SUPABASE_*` so `next build` can run without a real
project. Keep those three in sync between `vitest.config.ts` and
`.github/workflows/ci.yml`.

The MCP server in `mcp-server/` is a separate npm package (`taamul-connect-mcp`)
with its own `package.json`/`tsconfig.json` — the root scripts never
build or typecheck it. Use `npm --prefix mcp-server run typecheck`.
The same holds for the Copilot agent in `copilot/` (Node 24):
`npm --prefix copilot test` and `npm --prefix copilot run typecheck`.

## Architecture

Next.js 16 App Router + Supabase (Postgres, Auth, Storage, Realtime, RLS).
Everything is **account-scoped**: a row belongs to an `account_id`, and RLS —
not application code — is the enforcement point.

### Route layout

- `src/app/(auth)` — login / forgot-password. There is **no self-service
  signup**; admins provision logins from Settings → Members. Invitation
  links are redeemed at `src/app/join/[token]`.
- `src/app/(dashboard)` — the authed app (inbox, contacts, pipelines,
  broadcasts, automations, flows, agents, notifications, settings), plus
  team chat at `/chat` (deal rooms at `/chat/rooms/[roomId]`),
  `/journeys`, `/calls`, `/worklist` (My worklist, see HR workflows) and
  the customer page `/contacts/[id]`. Tasks have
  no screen of their own (`/tasks` is only reserved in `middleware.ts`):
  they show on the customer page, the calls view and chat cards. Wrapped
  by `dashboard-shell.tsx`, which mounts the call layer and keeps a bank
  guest on `/chat` (`guestRedirectPath`) — UX only, since RLS gives a
  guest nothing else.
- `src/app/api/*` — internal routes for the dashboard. Error shape
  `{ error: string }`.
- `src/app/api/v1/*` — the versioned **public** API. Different contract:
  `{ data }` / `{ error: { code, message } }` via `lib/api/v1/respond.ts`,
  authenticated by API keys with `<resource>:<action>` scopes
  (`lib/api-keys/scopes.ts`) through `requireApiKey()` in
  `lib/auth/api-context.ts`, rate-limited per key. Don't leak internal
  wording into it. **`mcp-server/` is a thin client of this surface**, so
  a v1 contract change is a two-package change; `docs/public-api.md` is
  the published contract.
- `src/middleware.ts` — session refresh + redirect gating. Note the
  `withRefreshedCookies` wrapper: any response returned *instead of*
  `supabaseResponse` must carry the rotated auth cookies or sessions wedge.

Screens come in personal and team pairs: `/team-inbox` and
`/team-contacts` re-export the same client component as `/inbox` and
`/contacts` with a `teamView` flag — `/inbox` is My chats (assigned to
me, my own personal chats, chats shared with me) for everyone who has
the team view (`narrowsToMyChats` in `lib/inbox/my-chats.ts`: team
leader and up), the team view shows everything RLS will hand them
(migration 044). Per-module `layout.tsx` files are the server-side role
guard (`AdminOnlyLayout`); the sidebar merely hides links.

### Two Supabase origins (`src/lib/supabase/urls.ts`)

Self-hosted installs reach Supabase by two different routes, so:
`publicSupabaseUrl()` for anything the browser touches, `serverSupabaseUrl()`
(`SUPABASE_INTERNAL_URL`, falling back to the public one) for server code, and
`toPublicSupabaseUrl()` to rewrite server-built storage URLs before they reach
an `<img>`/`<audio>`. The session cookie name is pinned (`AUTH_COOKIE_NAME`)
because supabase-js otherwise derives different keys on each side and every
sign-in bounces back to `/login`.

### Auth and roles

- `lib/auth/roles.ts` — pure role ladder (`owner > admin > team_leader > agent >
  viewer > bank_guest`) mirroring the SQL `is_account_member(account_id, min_role)` CASE
  expression. Capability predicates (`canManageMembers`, `canEditSettings`, …)
  are the single source of truth; never compare role strings inline.
- The `owner` role is **shown as "Superadmin"** (ar المسؤول العام, ko
  슈퍼관리자; the product owner's call, 2026-12-11). Only the wording: the
  value stays `owner` in the enum, code, SQL and the v1 API. UI text and
  internal API errors name the role so; "owner" in UI text means only whose
  record it is (`src/i18n/role-wording.test.ts`).
- `bank_guest` (rank 0, migrations 082–083) is a partner bank's login.
  `current_account_id()` is NULL for a guest, so every account-wide
  policy denies them; access is opt-in per table (team chat, deal rooms).
  `ASSIGNABLE_ROLES` and `STAFF_ROLES` leave it out.
- **Who sees whom (449)**: `private.people_visible_to` is the one rule
  (the saved matrix `chat_dm_rules` plus fixed exceptions) and RLS on every
  table that lists people applies it. Service-role code that names,
  assigns or invites a person asks `lib/auth/people-visibility.ts` first;
  a name a screen does not find reads "Colleague": `auth-roles.md`.
- One login can hold a profile in several workspaces, the active one
  marked `is_active`; see **Workspaces** below.
- `lib/auth/account.ts` — **server-only**. API routes call
  `await requireRole('admin')` for a loaded context (`supabase`, `userId`,
  `accountId`, `role`) and `return toErrorResponse(err)` in one catch.
- `lib/auth/conversation-visibility.ts` — client-side mirror of the
  `can_view_conversation` / `can_view_contact` SQL functions (migrations 042 and
  043). It informs UI decisions only; the DB decides. Change one, change both.
  Since 217, `conversations_select`, `messages_select` and `messages_insert`
  restate `can_view_conversation` / `can_view_personal_chat` as set
  membership over `contact_visibility_people()` and
  `personal_number_visible_ids()`, because the per-row calls timed out for
  leaders and agents. A change to either function changes those three
  policies too; `verify-conversations-select-set-based.sql` compares them.
- Client side: `hooks/use-auth.tsx` (profile/account context),
  `hooks/use-can.ts` and `components/auth/require-role.tsx` for gating.
- Workspaces: every policy means the caller's **active** account
  (`is_account_member`, `current_account_id`); see the Workspaces entry
  in the module index.
- The rest of the auth rules (contact owner follows its chat 169,
  deactivation 069/199, a leaver's team leader takes over 446, member
  password 140, member details 167):
  `docs/agents/auth-roles.md`.

### Module index

Each module's full rules live in `docs/agents/<slug>.md`, moved there
verbatim from this file. **Read the module's file before changing that
area**; the line here is only the invariant that most often bites. A new
module gets its own file and one line here; don't grow this file.

- **WhatsApp connection** (`lib/whatsapp/*`, 040, 046, 060–062, 144, 190–191, 443, 464–466, 471, 475, 476) → `whatsapp-connection.md`. Only `channels.ts`/`provider.ts`/`inbound-pipeline.ts` touch gateways or `decrypt`; new work is shared evenly between the connected company phones (`spread.ts`, 466; `wa_number_load` says who takes part), one that is disconnected gets none, an ongoing chat is never moved without the person's click; a service-role read of `whatsapp_config` leaves out `automation_only`; inbound: nothing side-effecting above the `messages` idempotency boundary, work awaited inside `after()`; what a number missed while down is read back through the same queue, never from another phone (471); provider switches exhaustive with a `never` default; what the numbers page says about a number is decided only in `number-overview.ts`.
- **Taamul Compass** (`lib/compass/*`, 056) → `compass.md`. Notify is Meta only, existing conversation untouched, once per `idempotency_key`.
- **Team activity** (`lib/team-activity/*`, 068, 073, 074, 204–206) → `team-activity.md`. Definitions live in SQL; defaults in three places agree; hard restrictions fail open.
- **Chat tags** (`lib/chat-tags/*`, 075–076) → `chat-tags.md`. Writes go through `writeConversationChatTags` (compare-and-set); opt-out is `contacts.opted_out_at`, not a tag.
- **Pipelines** (`lib/pipelines/*`, 080, 138) → `pipelines.md`. Visibility follows the deal's owner; `assigned_to` is a profile id, `user_id` an auth id.
- **Workspaces** (`lib/auth/my-workspaces.ts`, 082–083, 105) → `workspaces.md`. A read by `user_id` alone is multi-row: scope it or use `pickActiveProfile`.
- **Edge security** (`lib/edge/*`, 084) → `edge-security.md`. Webhooks never answer 429; replay is claim then confirm; keys from the authenticated row.
- **Tasks** (`lib/tasks/*`, 085) → `tasks.md`. System writers use only `createSystemTask` / `closeSystemTasks`; holder-role lists change together.
- **Journey bot** (`lib/journeys/*`, 086) → `journey-bot.md`. `journey_commit` is the only writer; only SEND is at-most-once.
- **Team chat** (`lib/chat/*`, 087, 143, 156–160, 172, 450, 468) → `team-chat.md`. Writes are `chat_*` RPCs with their own GRANT; apply 156–160 in order, once; staff's list shows announcement channels, private channels and direct messages only.
- **Deal rooms** (`lib/deal-rooms/*`, 088) → `deal-rooms.md`. Guests never read `deal_rooms`; `deal_room_admit_block` is the one admit rule.
- **Phone system** (`lib/pbx/*`, `lib/call-analysis/*`, 089, 103–104, 113, 119, 340, 357, 402) → `pbx.md`. Never log or store recording/socket URLs; `pbx_can_view_call` decides who sees a call; a transcript is read only after a `transcript` access-log row (the automatic review job aside: no person sees it).
- **WhatsApp groups** (`lib/groups/*`, 114, 173, 208, 219, 388, 389) → `whatsapp-groups.md`. Group traffic never enters `messages`; access lives in SQL and `access.ts`; personal-number groups are read + reply only.
- **Submission groups** (`lib/submission-groups/*`, 115, 136, 141, 173–174, 421, 422, 426, 441, 456, 457, 476, 477) → `submission-groups.md`. Writes are `sg_*` RPCs only; `sg_rule_can_read` ↔ `rules.ts`; a WhatsApp group is made only with a slot (`wa_group_spaced_slot`: its number's pace, 457, and a safe interval since the workspace's last one on any number, 477), by the connected company phones one after another (`groupTurn`, 476), and after an unanswered attempt never on another number before its own was looked through.
- **Customer documents** (`lib/customer-docs/*`, 178) → `customer-documents.md`. Recording never throws; the NAS copier never runs in the app.
- **Document reading** (`lib/doc-reading/*`, 386) → `doc-reading.md`. No Jev, no escalation; text read from an enhanced copy is never trusted until a person confirms it (`needs_check`); the original is never changed.
- **WhatsApp history import** (`lib/wa-history/*`, `scripts/wa-extractor`, 400–401, 405) → `wa-history.md`. Never writes to `messages`, never sends; extraction only in the locked-down sidecar and the backup key only in memory; writes are service-role `wa_history_*` RPCs, reads RLS + `can_view_contact`.
- **Conversion chance** (`lib/conversion/*`, `scripts/conversion-server`, 387) → `conversion-chance.md`. On demand only; the DeepMost network is never altered (Taamul adjustments live in `constants.ts`, pinned to the operator doc); chat read through the caller's RLS, signals by one fixed service-role rule, a case-derived score readable only with `case_rls_can_read`; `assertAiTransfer` (`conversion_score`) before the sidecar; never a personal chat; scores hold no text.
- **Departments** (`lib/auth/departments.ts`, 192) → `departments.md`. Defaults in SQL and `DEPARTMENT_DEFAULTS`; restriction is layout/API, not RLS.
- **HR workflows** (`lib/hr/*`, 200–203, 212–213, 215, 226) → `hr-workflows.md`. No new visibility (`hr_can_see`); AI drafts never send; restating migrations: apply in order, once.
- **Contact search** (`lib/contacts/fuzzy-search.ts`, 193) → `contact-search.md`. `search_contact_candidates` repeats the contacts SELECT policies: change both.
- **Second brain** (`lib/brain/*`, 194–196, 392–393) → `second-brain.md`. Off by default; TS redaction must cover what the SQL guard refuses.
- **Cases** (`lib/cases/*`, 122–130, 134, 179–187, 214, 225, 356, 423–425, 456) → `cases.md`. Check the case's account against the ACTIVE account before any service-role call.
- **Change checker** (`lib/change-checks/*`, 427) → `change-checks.md`. Rule checks only, no customer text in a finding or bell; a missing switch is on; findings written by the service role, people only dismiss (`change_check_dismiss`); `change_check_keys()` ↔ both table CHECKs.
- **Agent work** (`lib/agent-work/*`, 428, 431, 433, 434, 436, 437, 452) → `agent-work.md`. Nothing runs without a person (`auto` behaves as `ask` until phase 6); trust set only through `agent_tool_trust_set`, people decide only through `agent_proposal_decide`; `agent_tool_never_auto()` ↔ `NEVER_AUTO`, `agent_trust_raise_rule()` ↔ `RAISE_RULE`.
- **Case desk** (`lib/desk/*`, 220, 229–235, 248) → `case-desk.md`. Check character lives in SQL and TS; `DESK_REFUSALS` read from the migration.
- **Health and metrics** (`lib/metrics/*`, `lib/db-schema/*`, 228, 462) → `health-metrics.md`. `/api/healthz` never touches the database; edge-refusal counting never changes the answer; a new migration needs `npm run schema-markers`.
- **Server monitor** (`lib/server-monitor/*`, `scripts/server-monitor.mjs`) → `server-monitor.md`. The app only reads the collector's snapshot file, as untrusted input; two gates, admin and `SERVER_MONITOR_ACCOUNT_IDS`; no gateway session id leaves `buildView`.
- **Privacy, PDPL** (`lib/privacy/*`, 221–224, 229, 406) → `privacy.md`. Every table is in `data-map.ts`; a new AI call path calls `assertAiTransfer`.
- **OpenDesk / Taamul sales** (`lib/taamul-sales/*`, 139) → `opendesk.md`. HMAC before parsing; synchronous on purpose; never log a payload.
- **Coordinators** (`lib/coordinators/*`, 133) → `coordinators.md`. Not a role; `can_view_conversation`/`can_view_contact` deliberately unchanged.
- **CRM memory and vault** (`lib/memory/*`, `lib/vault/*`, 121, 129) → `memory-vault.md`. Redact (and tokenise) before storing; the app encrypts, never the DB.
- **Assistant safety** (`lib/assist/*`, `lib/chat-assist/*`, `lib/case-assist/*`, `lib/call-assist/*`, 120, 132, 343) → `assistant-safety.md`. Called only by the inbox, case and call-transcript Assistant panels, the staff assistant and the agent work queue (an approver's own run), always supervised (every WRITE waits for the person); no tool sends to a customer; fail closed; the model never sees the nonce.
- **Staff assistant** (`lib/staff-assist/*`, `/api/assist/staff`, 420) → `staff-assistant.md`. Eight READ tools and one WRITE, a customer note (unknown names denied); each reads the way its screen does; the note is written only by the person's own Save, and its text never enters the pending action (which is kept for ever), only its hash; one `generateReply` per round (`staff_assist`), at most 6 rounds and 50 s; its own switch, off by default; nothing else stored but audit counts.
- **Copilot** (`copilot/`, `lib/copilot/*`, `/api/copilot/*`) → `copilot.md`. A separate eve service on a read-only v1 key; owners/admins only; the app mints every token and seals each session to its person; every message passes `assertAiTransfer`.
- **Meeting note taker** (`lib/notetaker/*`, 359) → `notetaker.md`. A self-hosted Vexa bot for Google Meet; settings have no client grant (the key never leaves the server); read the session through RLS before any service-role step; notes claimed once.
- **Brain sync** (`lib/brain-sync/*`, 384) → `brain-sync.md`. The brain repo's bundle loads into the bot; `brain_apply_bundle` is the only writer of brain-managed state and `diff.ts` mirrors it (change both).
- **Agent reviews** (`lib/agent-reviews/*`, `/agent-reviews`, 403, 412, 413) → `agent-reviews.md`. Never deleted or changed (triggers refuse every role); only the customer-derived AI text is cleared on erasure or retention; one writer, `agent_review_create` (service role, actor named); the AI part needs its signed pass; the AI text is read only through `agent_review_report`, by someone who can open the reviewed call or chat (`agent_review_can_open_chat` restates `conversations_select`: change both). Automatic AI reviews (413, `auto-run.ts`): a recording goes only to a speech service on our own network, only masked text to the AI, and their rows hold no words.
- **Call analysis trial** (`lib/call-trial/*`, `/reports/call-trial`, 448) → `call-trial.md`. Together AI on a few recordings, kept apart from call transcripts, AI usage and the automatic reviews; admins only, no client grant on its tables; words read only after a `transcript` access-log row; a step saves only where status and `attempts` are still what it claimed.
- **Staff alerts** (`lib/staff-alerts/*`, 415, 417, 438, 442–444, 446, 451) → `staff-alerts.md`. Automatic WhatsApp to staff's personal numbers (414); counting lives in SQL (`private.staff_alert_people`, calls restate 397); runs/sends written only by the service-role functions of 415 and 438; once per rule per day, at most once per message; never a contact, chat or `messages` row; `types.ts` ↔ 415 CHECKs ↔ `validate.ts`. Cases that stay in To submit (438, 442): one summary per person, step and day, no customer name in the log, a staff-only line in each chat it named. Cases in Returned to RO (444): only a banner, each person's own cases and, for a team leader, those of somebody who left their team (446). A workspace's number for automatic messages (443) sends all of them and nothing else. Approved cases that are not funded (451, `lib/cases/funding-run.ts`; since 456 only while Compass says Approved UF): a bell and a message to the person responsible, and the one message here that goes to a customer, from a company number or the case's group; both off by default, claimed, handed off and counted in the shared daily cap.
- **Video meetings** (`lib/meetings/*`, 106, 111–112, 176) → `meetings.md`. The session owns the call; background effects fail closed; keep the pre-176 fallback.
- **Calendar and web push** (`lib/calendar/*`, `lib/push/*`, 108–110, 117, 197) → `calendar-push.md`. Only the organiser edits; push routes 503 without VAPID keys.
- **Smart insights** (`lib/insights/*`, 147–153, 197) → `smart-insights.md`. Off until switched on; ordinal keys and redacted text only; a person always wins.
- **Release 2026-11-22** (236–253, 257, 404: assignment, response times, worklist, notes, voice library, CSAT, web form, saved views, recycle, drafts, contact sort) → `release-2026-11-22.md`. `assignment_rotate_assign` is the only automatic assigner, bar a Compass case's agent, the person a broadcast names (404) and the morning brief's hand-over (458); notes never enter `messages`.
- **Shell and reports** (`nav-items.ts`, 254–255, `lib/csv/build.ts`) → `shell-and-reports.md`. A new screen is added in `nav-items.ts` once; CSV always through `build.ts`; a failed request is told in words (`useFailureWords`), never as a status, and our 502/504 leaves as 503 (`appStatus`).
- **Flows vs Automations, crons** (`lib/flows/*`, `lib/automations/*`) → `flows-automations.md`. Seven `x-cron-secret` endpoints; a new background job joins the automations cron.
- **AI** (`lib/ai/*`, 030, 052, 054, 077–079, 081, 154, 290, 390, 418, 467) → `ai.md`. Every dispatch records one outcome; `ai_usage_log.mode` ↔ `LogAiUsageArgs` ↔ `byMode`.
- **TypeSafe** (`lib/typesafe/*`, 063–064) → `typesafe.md`. `act: false` changes nothing; no database id goes into TypeSafe state.
- **Morning brief** (`lib/morning-brief/*`, 453, 458, 460) → `morning-brief.md`. Rules decide the priority, AI only writes a summary and next step (`generateReply`, mode `morning_brief`, fails closed); note text and personal chats never reach the model; chats filtered by `conversation_note_user_can_see`; sent through the staff-alert send log (once per person and day); drafts never send; customer voice notes are read only by our own in-house speech service (`voice-notes.ts`); the team leader is told at noon about customers still waiting 4 h+ (`morning_brief_leader_claim`, once per leader and day) and at 17:00 gets their team's undone tasks by member (`morning_brief_evening_claim`, 460), and a note's writer gets a bell when the mention is still unanswered (`morning_brief_mention_bells`, once per note and person); meetings in the brief ring 15 min before, deduped through `calendar_reminders_sent` (`morning_brief_meeting_bells`). Acting by itself (458, three switches, each off with its own daily cap): drafts go to customers only on the person's own WhatsApp answer to the number for automatic messages (`morning_brief_draft_claim`); an answer counts only for today's brief, and drafts travel only from that number; the hand-over of a waiting chat whose agent is away is the one automatic assigner beside `assignment_rotate_assign`; a holding reply is not an answer (the database keeps the wait), at most one per customer and day, sales chats only; 458 restates functions of 237, 345, 432 and 451: apply it again after any of those.
- **Case withdrawals and follow-up** (`lib/withdrawals/*`, 429, 454) → `case-withdrawals.md`. A customer withdrawal reaches Compass only through submit after a team leader's approval; agents only write questions (never contact a customer, change a stage or decide); chat is redacted before any model, failing closed to fixed questions.
- **Outbound webhooks** (`lib/webhooks/*`, 134) → `outbound-webhooks.md`. Signed, SSRF-guarded, at-most-once, never throws; `WEBHOOK_EVENTS` ↔ 134.
- **Ontology** (`lib/ontology/*`, `docs/ontology/`) → `ontology.md`. Generated: edit `concepts.ts`, run `npm run ontology`; every table needs an area.

### Realtime, presence, and the latency budget

`hooks/use-realtime.ts` subscribes to `postgres_changes` on
`messages`/`conversations`; RLS is replayed per subscriber, so a
subscription can't leak rows a query wouldn't. Callbacks are held in
refs so a parent re-render doesn't tear down the channel.

Presence (`lib/presence.ts`, migration 024) stores only what an active
client reports (`online`/`away`); **offline is derived from heartbeat
staleness**, never written — a closed tab can't be trusted to write.

Latency shapes several decisions that look like premature optimisation
but aren't: on a tunnelled self-host the same query is ~20ms from the
origin and ~700ms through Cloudflare. Hence `experimental.staleTimes` in
`next.config.ts` (caching the *shell* of dynamic routes — safe because
dashboard screens are client components that fetch their own data on
mount; the sidebar fully prefetches its role-guarded routes, so a
guard's answer can be served from the router cache for up to 5 minutes
(`staleTimes.static: 300`): a demoted admin can reopen an admin
screen's shell for that long, but its data stays RLS- and API-gated)
and `lib/client-cache.ts` (`cachedQuery`, a TTL cache for
slow-moving reference data: chat tags, members, team rosters, channel
status); its keys must name the *question* including any user/team
parameter, or two users on one device read each other's data.
Conversations, messages, and contacts never go in `client-cache.ts`
(a TTL hit skips the round trip). They may be kept only in
`src/lib/session-cache.ts` (`useSessionQuery`), under the rule the
product owner approved: **memory only** (never localStorage,
IndexedDB or any other disk); **kept separately per user and
workspace** (`sessionKey(accountId, userId, question)`); **wiped on
sign-out, workspace switch or user change** (`use-auth.tsx`:
`sessionCache.clear()`, `noteSessionUser`); and **always refreshed the
moment it is shown** (no TTL; a cached value is only a starting point).

### `next.config.ts` is a constraint file

Every block there is a fix for a specific production failure, documented
in place. In practice: the CSP (built in `src/lib/csp.ts`, pinned by
`csp.test.ts`) is `Content-Security-Policy-Report-Only` and any new
external origin (script, image, `connect-src`) has to be
added there before it will work once enforcement is flipped on;
`output: "standalone"` is what the Dockerfile runs; `allowedDevOrigins`
is why HMR survives an ngrok/Cloudflare tunnel; the `Cache-Control`
rules exist because a CDN once served year-old HTML pointing at deleted
chunk hashes.

### Database migrations

`supabase/migrations/NNN_*.sql`, applied by hand against the Supabase project —
nothing in the app runs them. Every statement is guarded (`IF NOT EXISTS`,
`ON CONFLICT`) so files stay re-runnable, which also means a typo'd object name
is a silent no-op; `.github/workflows/migrations.yml` replays the whole stack
against a clean Postgres and asserts `supabase/ci/verify-schema.sql` (it only
fires on `supabase/**` changes). It replays through `psql` in autocommit, not
the CLI's runner (off in `config.toml`: 044 adds an enum value and uses it in
one file), after `supabase/ci/classic-grants.sql` restores the default grants
a classic Supabase project gives `anon` / `authenticated` / `service_role`,
which the CLI's current image no longer sets and the migrations assume. A
verify file that commits its fixtures (older ones do) leaves its users behind:
give a new file's fixture emails a prefix of its own. In a verify file, read
a row back in a separate statement from the call that writes it: a subquery
in the same expression sees the snapshot from before the call (327's cap
check once read a held row as still queued). Apply 082 and 083 in separate runs (a
new enum value cannot be used in the transaction that adds it); 087 and
088 refuse to apply except as a superuser or BYPASSRLS role. A schema
change ships as: new numbered
migration + a **Migration required** note in `CHANGELOG.md` + updated TS
mirrors of any SQL predicate.

A function no client may call lives in the schema `private` (407): never
add it to the exposed schemas (`PGRST_DB_SCHEMAS`). Under row-level
security only a LEAKPROOF condition (`=` on a plain column, not a function
over it) is an index condition; the rest runs after the policy, on every
row it passes (382's check took 980 ms that way), so read such a plan as
a signed-in person, never as the owner.

Files carry no BEGIN/COMMIT, and a hand apply runs in autocommit, so a
migration that can refuse itself on existing data runs every refusal scan
in one block **before its first DDL** (130 once left a half-applied schema
that broke every new submission). A plain `psql -f` keeps going after an
error, so 130's scan records the refusal, sets the session
`default_transaction_read_only`, and raises in the next statement. When a migration adds keys to a function
returning JSON, check older verify files for an exact key-list assertion
(`verify-bank-dashboard.sql` has one).
Re-running a file must not undo a later one: a later migration that
`CREATE OR REPLACE`s an earlier file's function is reverted when the
earlier file is re-applied. Keep one body in the earlier file and reach
the later objects behind a `to_regprocedure` / `to_regclass` guard (194),
or document "apply in order, once" (157-160).

### i18n

`next-intl`; catalogues in `messages/*.json` (`en`, `ar`, `ko`). The locale is
per request (`src/i18n/locales.ts`): the `NEXT_LOCALE` cookie (written at
sign-in and by Settings → Appearance from `profiles.preferred_language`, 259,
set only through `set_my_language`), else the build-time
`NEXT_PUBLIC_APP_LOCALE`, else `en`; `LOCALES` ↔ 259's CHECK. Fallback is
whole-file, not per-key, so `messages.test.ts` enforces key parity with
`en.json`, and `ar-catalogue.test.ts` that every `ar` string keeps its en
string's ICU shape. Strings containing literal `{{1}}` placeholders or raw HTML
are not valid ICU — read them with `t.raw()` / `t.rich()`, and
`icu-safety.test.ts` fails if one is wired to plain `t()`. The root layout sets
`<html dir>` (`rtl` for `ar`), so use logical classes (`ms-`, `ps-`, `start-`,
`text-start`, `rounded-s`, `border-s`) and run `node scripts/rtl-sweep.mjs`
after a merge; a back/forward icon needs `rtl:rotate-180` by hand. Don't add
`rtl:space-x-reverse`: Tailwind 4's `space-x`/`divide-x` already mirror.
`request.ts` names next-intl's time zone (`DEFAULT_TIME_ZONE`): without it
times take the server's, UTC. `docs/languages.md`.

## Conventions

- Path alias `@/*` → `src/*`. Tests are colocated as `*.test.ts(x)`; pure logic
  lives in `lib/` precisely so it can be unit-tested without I/O.
- UI is shadcn (`style: base-nova`, neutral, lucide icons, base-ui
  primitives) in `src/components/ui` — regenerate via the shadcn CLI
  rather than hand-editing. Charts use `src/components/tremor` + recharts.
- Dark mode is `html[data-mode='dark']`, never a `.dark` class; the
  `dark:` variant is keyed to that attribute (`globals.css`). Prefer
  semantic tokens (`bg-card`, `text-muted-foreground`, `bg-wa-*`) and the
  status tokens (`text-success` / `bg-success-soft`, `warning`, `info`,
  `destructive` / `bg-destructive-soft`) over raw palette classes; a raw
  hue (an identity colour such as a calendar or stage colour) needs a
  shade per mode (`text-violet-700 dark:text-violet-300`). Never a
  `text-*-300/400` without a light-mode pair: it vanishes on white.
  The default accent is `taamul` (brand blue); dark mode lifts every
  accent and puts dark text on it.
- Light mode puts near-white cards (`bg-card`) on a neutral grey canvas
  (`bg-background`). No surface carries a hue (a blue-tinted ramp read
  as a colour cast, 2026-11-16) and none is pure white (users found it
  too bright). So `bg-background` inside a card reads as a grey hole: inner
  surfaces use `bg-card-2`. Don't override a field's fill:
  `Input`/`Textarea`/`SelectTrigger` own it (`bg-card`, dark
  `bg-input/30`); a native field takes `border-input bg-card
  dark:bg-input/30`, and only a read-only one is grey. The main nav is
  dark in both modes (`data-mode="dark"`) and brand navy in light mode
  (the `[data-nav]` block in `globals.css`); scrims are `bg-overlay`.
- Prettier: single quotes, semicolons, 80 cols, `prettier-plugin-tailwindcss`.
  Most of the tree predates this — format the files you touch, not the repo.
- `NEXT_PUBLIC_*` values are inlined at build time — changing one requires a
  rebuild, not just a restart (see `scripts/sync-tunnel-url.sh`).
- Commit style: `type(scope): imperative summary`; body explains the *why*.
- This is **Taamul's own product** (it started from an open-source template;
  nothing links back to it any more, and `LICENSE` keeps the original MIT
  notice as required). User-visible changes belong in `CHANGELOG.md` and
  operating behaviour is documented in `docs/` (see `CONTRIBUTING.md`) — `whapi.md`, `meta-cloud-api.md`,
  `docker.md`, `public-api.md`, `mcp.md`, `campaign-journeys.md`,
  `compass.md`, `typesafe.md`, `team-activity.md`, `ai-agent.md`,
  `meetings.md`, `whatsapp-groups.md`, `submission-groups.md`,
  `cases.md`, `memory-and-vault.md`, `assistant-safety.md`,
  `coordinators.md`, `workspaces.md`, `security.md`, `tasks.md`,
  `journey-bot.md`, `internal-chat.md`, `yeastar.md`, `calendar.md`,
  `push.md`, `taamul-sales.md`, `openwa.md`, `jev-insights.md`,
  `customer-documents.md`, `departments.md`, `second-brain.md`,
  `hr-workflows.md`, `case-desk.md`, `privacy.md`, `monitoring.md`,
  `case-csat.md`, `chat-notes.md`, `voice-library.md`, `web-form.md`,
  `recycle.md`, `funnel-report.md`, `chat-tag-report.md`, `copilot.md`,
  `call-transcripts.md`, `call-trial.md`, `notetaker.md`, `brain-sync.md`,
  `agent-reviews.md`, `wa-history.md`, `server-monitor.md`,
  `staff-alerts.md`, `agent-results.md`, `change-checks.md`, `agent-work.md`,
  `submission-dashboard.md`,
  `case-withdrawals.md`, `morning-brief.md`.
- Comments here carry the history of a bug — when a comment explains why code is
  shaped oddly, treat it as a constraint, not noise.
