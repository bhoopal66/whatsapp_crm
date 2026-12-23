> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### WhatsApp groups (`lib/groups/*`, migration 114)

Groups on a Whapi or any OpenWA number (208 + 388: `whatsapp_groups_guard`
↔ `canHostGroups`; `whatsapp_group_can_create`, company numbers only, ↔
`canCreateGroupsOn`; `verify-groups-on-openwa.sql`), at `/groups`. OpenWA goes through
`openwa-groups.ts` behind the same facade; a gateway without the create job
(OpenWA before 0.34 on whatsapp-web.js) answers 501 → `create_unsupported`.
WhatsApp Web lists the members by hidden ids: a read that has to know who they
are is `getGroupWithPhones`. `docs/whatsapp-groups.md` is the contract.

- **Personal-number groups (388, 389).** `whatsapp_groups.personal_owner_id`
  (NULL = company group) is stamped by the guard on INSERT and frozen.
  Visibility and send are the 190/191 personal rule (owner, owner's team
  leader, owner/admin), not creator/manager; `canViewGroup` /
  `canManageGroup` mirror it. Read + reply only: every management route
  answers 409 `personal_group_read_only`, the UI hides those controls
  (`isPersonalGroup`, `readOnlyBlocks` in `group-page.ts`); a manager row
  is refused by trigger `whatsapp_group_managers_not_personal`. 389 imports
  text history once (≤2,000 messages a group). `verify-personal-number-groups.sql`.
- **388 is "apply in order, once":** re-applying 114, 208, 218, 219, 299 or
  355 reverts parts of it (its header lists what); re-apply 388 after any.

- **"Funded or unfunded" (2026-12-15)** is worked out on every list read
  (`lib/groups/funding.ts`) and never stored: a member's number is the
  number of a customer whose submission group is ACTIVE with `approved_at`
  (422). Read the cases and the members through the caller's RLS, never the
  service role: the section would tell of a case they may not see. Match the
  number (`internationalForms`: contacts hold local ones too), not
  `contact_id`: a member added by an event has none. The list row's
  `not_funded` is what both the tag and `inSection` (`ui.ts`) read;
  `has_new`, told for these groups only, restates 146's unread rule.
- **Separate tables** (groups, participants, managers, invite link, the
  group's own message log): group traffic never enters `messages`, so the
  inbox, flows, automations, AI and webhooks never see it.
- **Writes go through the routes** (`/api/whatsapp/groups/*`) on the
  service role, after an RLS-client check of the caller (`loadGroupForCaller`).
- **A submission group is never one of these (299).** Its mirror row (same
  account and WhatsApp id) is hidden by both id functions, 404 in
  `loadGroupForCaller` (admins too) and skipped inbound; the row is not
  deleted. `verify-submission-groups-not-groups.sql`.
- **Access lives twice:** the SQL predicates and `lib/groups/access.ts`;
  change one, change both. `verify-whatsapp-groups.sql` asserts the SQL.
- **Inbound** (webhook events, join requests, bells) is `lib/groups/inbound.ts`.
- **Files** (`lib/groups/inbound-media.ts`): after the row is stored, the
  one-to-one mirror copies the bytes to `chat-media` `inbound/` (never
  `staged/`, which is swept, nor `groups/`, which staff may send from) and
  a compare-and-set fills `media.link`. Best effort, in `later`. Submission
  groups keep Whapi's link: their table has no RPC that updates `media`.
- **Delete** (`POST /api/whatsapp/groups/delete`, owner/admin) is for
  good: a still-joined group is left on WhatsApp first (failure deletes
  nothing), then `whatsapp_group_tombstones` (173), then the row;
  children cascade. A submission group is refused. `persistGroupSnapshot`
  and Sync skip tombstoned groups; Sync skips submission groups too.
- **Staff numbers (219).** A live agent/team leader's saved number
  (`coordinator_phones`) follows group access both ways: the managers
  PUT adds/removes it (`lib/groups/manager-numbers.ts`; a removal reads
  `staff_removal_phone`, 299, which a deactivation does not empty, and
  reports `no_saved_number`), the
  `whatsapp_group_participants_staff_manager` trigger (AFTER INSERT
  only, so a snapshot upsert never re-grants a removed manager; for the
  same reason a snapshot naming nobody deletes nobody) makes
  a joining number a manager. Submission groups: the access route
  (`lib/submission-groups/staff-number.ts`) and `sg_staff_number_joined`
  (Add number, webhook add events). WhatsApp failures never undo the
  CRM write. `verify-group-staff-numbers.sql`.
- **Limits** (`add-budget.ts`): adds, creates, invite links and managers'
  numbers share two hourly budgets (person, number); creates have a daily cap.
- **Sync's empty list** (`sync/route.ts`): while groups are known on a number,
  an empty list marks none `left` until a second Sync, ten minutes to an hour
  later, finds it still empty; until then `incomplete: true`.
- **Partial answers say so.** Sync returns `failedNumbers` (labels only) and
  `failedGroups`; the list returns `partial: true` when the submission read
  failed, and the client keeps its submission rows. The managers PUT takes
  `base` (the set the tab loaded) and applies the difference only.
- **Group pictures**: "no picture" is a 404 kept ten minutes, `?v=0` only; the
  `/api` no-store rule in `next.config.ts` leaves the icon path to its route.
- **An unconfirmed create** (`create-outcome.ts`): only a definite refusal is
  retryable; else 502 `create_unconfirmed`, and the same name within 5 minutes
  is 409 `create_repeat`; `after()` gives the one new Whapi match to its creator.
- **`syncManagerNumbers`** lives in `manager-sync.ts`: managers PUT and create.
- **Pacing** is anti-ban: 5 adds per call, 3 s apart, 50 per operation,
  invite-link fallback; opted-out contacts are skipped; 20 sends/min/group.
