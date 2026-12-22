> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Shell and reports (Round 6, migrations 254–255)

- **Shell.** `nav-items.ts` is the one list of screens: the sidebar, the
  Ctrl+K bar (`lib/command`) and the phone bottom bar (`MOBILE_TAB_HREFS`)
  all filter it through `isNavItemVisible`, so a new screen is added there
  once; role guards stay in the module layouts. `/team-inbox` and
  `/team-contacts` are the Team side of `TeamViewSwitch`, not nav rows (on
  the inbox the other side is My chats: `lib/inbox/my-chats.ts` says who is
  narrowed and which route is their wide list, and every link that counts
  other people's chats goes through `wideInboxPath`); HR is
  one row (`/hr`) over `HR_TABS`. The page title is the top bar's `<h1>`
  only. There is no account menu and no Settings nav row (the product
  owner's calls, 2026-12-15). Settings is the gear (`settings-link.tsx`,
  `SETTINGS_NAV_ITEM`; the Ctrl+K bar lists it too) and the person's name
  opens their profile (`profile-link.tsx`), both in the top bar and on the
  profile card at the foot of the sidebar. Sign out is an icon on that card
  only (`sign-out-button.tsx`) and asks first: a sign-out also drops unsent
  team chat drafts. A bank guest has no gear, and their name opens
  Workspaces. The dark/light switch is in the top bar, on a phone at the top
  of the drawer. Fold state is localStorage (try/catch). The phone drawer traps focus
  (`trapTabTarget`); the chat header's action buttons stay mounted inside
  the Chat actions menu because their dialogs live in them.
- **`<main>` is the page's scroller, and `relative`.** `sr-only` text is
  absolutely positioned: without a positioned ancestor it hangs on the
  document, and one far down a table lets the wheel move the top bar and the
  menu off the screen. A scroller inside a page needs its own `relative` for
  the same reason (the group lists).
- **A failed request is told in words** (the product owner's rule,
  2026-12-22): never a status, never the browser's "Failed to fetch". A
  screen throws `RequestError(res.status, body)` and shows
  `useFailureWords()(err)`: the route's own `{ error }`, else a sentence of
  `Common.failure`. What supabase-js hands over is no `Error` but a plain
  object, worded for a log: it reads as the screen's own line (the second
  argument), so log the original. `lib/http/no-bare-status.test.ts` looks
  for the old ways. A route's `{ error }` is therefore read by people: no codes in it,
  they go to the log (`gatewayErrorFields`).
- **A 502 or 504 of ours leaves as 503.** Cloudflare puts its own page in
  place of the body of every 502 and 504 an origin answers, so the words, the
  Retry and the offer to switch numbers were lost. `installPassableStatus`
  (`instrumentation.ts`, `lib/http/passable-status.ts`) sends such a JSON
  answer as 503, with the route's own status in `x-app-status`. Routes go on
  answering 502 and 504; a screen that tells one apart reads
  `appStatus(res)`, not `res.status`, and a bare 503 must not mean "not set
  up" where the route can also answer 502. `/api/v1` keeps its published
  statuses.
- **Funnel (254, `docs/funnel-report.md`).** `funnel_report()` (DEFINER,
  owners/admins of the ACTIVE account) returns the page as one jsonb: a
  cohort of company chats created in the period, followed to now. Stage
  definitions live in SQL and the doc: change both. `verify-funnel-report.sql`.
- **Chat tag report (255, `docs/chat-tag-report.md`).** Counts only, never
  text, names or phones. `chat_tag_report` (DEFINER) answers the owner or a
  live grantee in `report_access` (written only by the owner's
  `report_access_set`; deactivation keeps the row, which opens nothing
  until reactivation, 349; leaving the workspace deletes it, 256); the menu reads `report_my_access()`
  (`useReportNav`) and the pages keep `ReportAccessLayout`.
  `chat_tag_history` is written by a trigger that never fails the
  conversations write. Its functions are `chat_*`, so keep them revoked
  from service_role (`verify-internal-chat-admin.sql`). `REPORT_KEYS` ↔
  255's CHECK. `verify-chat-tag-report.sql`.
- **Agent results (419, `docs/agent-results.md`).** `agent_results_report()`
  (DEFINER, owners/admins of the ACTIVE account): outcomes per person in
  the period (credit to `cases.agent_id`), activity only as context.
  Definitions live in SQL and the doc: change both. `verify-agent-results.sql`.
- **Call quality (459, `docs/call-quality-report.md`).** `call_quality_report()`
  (DEFINER, owners/admins of the ACTIVE account): per person on the call,
  the saved analyses' scores, mood and engagement in the period and the
  period before. Reads only the score and the two fixed words, never text,
  so it writes no `call_access_log` row. `verify-call-quality.sql`.
- **CSV** always goes through `lib/csv/build.ts` (quotes every field,
  neutralises `= + - @` starts). Team activity and dashboard downloads are
  owner-only (`canExportReports`), checked in the route.
