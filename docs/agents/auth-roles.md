> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Auth and roles

- `lib/auth/roles.ts` — pure role ladder (`owner > admin > team_leader > agent >
  viewer > bank_guest`) mirroring the SQL `is_account_member(account_id, min_role)` CASE
  expression. Capability predicates (`canManageMembers`, `canEditSettings`, …)
  are the single source of truth; never compare role strings inline.
- **What people see.** The `owner` role is shown as **Superadmin** (ar
  المسؤول العام / مسؤول عام, ko 슈퍼관리자) since 2026-12-11: the product
  owner found "Owner" awkward. Only the wording changed: the value stays
  `owner` in `account_role_enum`, the code, SQL, the v1 API and its error
  texts. UI text and internal API errors name the role "superadmin";
  "owner" in UI text means only a record's owner (whose contact, chat,
  task, call or company it is). `src/i18n/role-wording.test.ts` fails on a
  catalogue string that says owner outside its record-owner keys. Not to be
  confused with the vault's `super_admin` grant role ("vault super admin",
  ar مسؤول أعلى, ko 최고 관리자) or the case role `super_admin` (what
  `owner` translates to).
- `bank_guest` (rank 0, migrations 082–083) is a partner bank's login.
  `current_account_id()` is NULL for a guest, so every account-wide
  policy denies them; access is opt-in per table (team chat, deal rooms).
  `ASSIGNABLE_ROLES` and `STAFF_ROLES` leave it out.
- **Role vocabularies.** Three sets of role names live side by side, and
  the same word can mean different things in each:
  - *Account role*, stored in `profiles.account_role` (`account_role_enum`):
    `owner`, `admin`, `team_leader`, `agent`, `viewer`, `bank_guest`.
  - *Case role*, never stored; translated from the account role:
    `super_admin` (owner), `admin`, `team_lead` (team_leader),
    `coordinator`, `agent`. The translations are deliberately three:
    - `case_account_role`: workspace-wide (122);
    - `case_role`: on one case. A team leader is `team_lead` only on their
      own agents' cases; `coordinator` means assigned to the case or holding
      its bank (161).
    - `brain_actor_role`: workspace-wide, plus `coordinator` for a bank
      holder (194).

    The desk, cases, bank workspaces and the brain compare these. TS:
    `CaseRole` / `CASE_ROLES`.
  - *Grant roles*, rows in a feature's own table: `vault_roles.role`
    (`admin`, `super_admin`) and `memory_acl.role` (`member`,
    `coordinator`, `admin`, `super_admin`). A vault role counts only while
    its holder is a live owner or admin account role (`vault_has_role`).

  Compare each value only with names from its own set:
  `account_role::text = 'super_admin'` and `case_account_role(...) = 'owner'`
  are never true, so such a check silently denies everyone.
  `src/lib/auth/role-vocabulary.test.ts` reads every migration and fails
  on either mix, and on the account enum drifting from `ACCOUNT_ROLES`.
- **Who sees whom (migration 449).** The product owner's rule: an agent
  sees their own team leader, the admins, HR and the coordinators; a team
  leader those and their own team; nobody sees another agent, or another
  leader and their team. `private.people_visible_to(ws, me)` is the one
  place that says it: the saved matrix `chat_dm_rules` (143, Settings →
  Team chat) plus what no setting changes: owners, admins and call
  reviewers see everybody; everybody on the staff sees the owners, the
  admins and their own leader; a leader sees whoever left their team
  (446); a bank guest sees only themselves.
  - *Tables.* The SELECT policies of `profiles`, `teams`, `team_members`,
    `member_presence`, `pbx_extensions`, `pbx_presence`,
    `assignment_chat_limits` and of a personal number in `whatsapp_config`
    take it. A new table that lists people does too.
    `whatsapp_channel_members` does not, on purpose: the screens read all
    of it to tell a shared number from a colleague's.
  - *Service-role code* gets no such help: whatever names a person to the
    caller asks `visiblePeople(ctx.supabase)`
    (`lib/auth/people-visibility.ts`) and leaves the name out, and refuses
    to newly assign, invite or add somebody the caller does not see (400
    `CHOOSE_VISIBLE`). Whoever is on the record already stays. SQL that runs
    as its owner uses `visible_people_ids()`.
  - *SQL that runs as the caller* (SECURITY INVOKER) reads a hidden person
    as missing. "Does this owner exist?" asked there answers no, and the
    work goes to somebody else: ask an owner-run helper, as
    `recycle_create_tasks` asks `recycle_task_holder()`.
  - *Screens.* A record still carries a hidden person's id. It reads
    "Colleague" (`personName()`, `lib/members/person-name.ts`), never an
    id, "Unassigned" or "Former member", and a form that did not touch the
    field keeps the person.
  - *Who stays named:* the writer of a message in a chat, group or channel
    one can open, whoever shares a private channel or deal room with the
    viewer, and the people of a call they sit in (`meeting_people`).
  A workspace without saved rules shows everybody to everybody:
  `create_workspace` starts with the recommended ones, the first workspace
  of a new login does not (many verify fixtures rely on that).
  `verify-people-visibility.sql` checks the tables, the functions and the
  grants.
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
- **A contact's owner follows its chat (migration 169).** `contacts.user_id`
  is the owner, not the creator: assigning the chat to a live staff member
  of the account moves it (`conversations_move_contact_owner`, any writer;
  unassigning leaves it, and an UPDATE that also changes `contact_id` moves
  nothing). The creator is `contacts.created_by`: `auth.uid()` on insert,
  else `user_id`, then frozen by a trigger; nothing displays it.
  `verify-contact-follows-assignment.sql`.
- **Deactivation (migration 069)** is `profiles.deactivated_at`, set
  only through `set_member_active` (PATCH `/api/account/members/[id]`
  `{ active }`), which the route pairs with a GoTrue ban. The ban stops
  sign-in and refresh; `is_account_member` / `current_account_id` /
  `current_role_rank` ignoring the profile is what neuters an access
  token issued before it, and the profile guard trigger stops a
  deactivated admin's RPCs. Since 199 a trigger on the NULL → time
  transition takes them off their team (member or leader) and unmaps
  their `pbx_extensions` in that workspace, then re-runs the number
  sync; direct number allocations stay, and reactivating restores
  nothing. `supabase/ci/verify-member-deactivation.sql` asserts this.
  Once it stands (after the ban), the route hands their chats and customers
  to their team leader (446, `toTeamLeader`): `member_handover_leader`, then
  `member_handover` as the admin. Calls of their own on purpose: a failed
  hand-over must not undo the deactivation (`handoverFailed`, and the
  hand-over window opens).
  When the ban is set, the route also ends the login's sessions
  (`end_member_sessions`, migration 399, service role) so an unban
  does not bring them back; a login another workspace still opens is
  not banned and keeps its sessions.
  Leaving the workspace (a removal) takes the same since 306
  (`profiles_leave_account_teams`); the ban stays, and only adding the
  person back lifts it. `verify-member-leaving.sql`.
- **Setting a member's password (migration 140)** is POST
  `/api/account/members/[id]/password`: `authorize_member_password_change`
  decides as the caller, then GoTrue changes it, then
  `log_member_password_change` (service role) writes an audit row in
  every workspace the person belongs to. Between the two,
  `end_member_sessions` (399) ends every session of the login: a reset
  is how a login is taken back. It never fails the request; a token
  already issued lasts until its expiry. The
  caller must strictly outrank the person in the active workspace **and
  in every other workspace the person belongs to**: one login opens them
  all. `canChangePasswordOf` mirrors only the first half (the roster
  cannot see other workspaces). `verify-member-password.sql`.
- **Editing a member's name and email (migration 167)** is PATCH
  `/api/account/members/[id]/details`: `authorize_member_details_change`
  (140's rule), then GoTrue for a new email (`email_confirm: true`, put
  back if the profiles write fails), then the profiles rows, then
  `log_member_details_change`. A field is an edit only when it differs from
  its `expected_*` (what the form showed); a stored value that moved is a
  409, and an email without `expected_email` never changes a login.
  `verify-member-details.sql`.
- **A member's personal WhatsApp number (migration 414)**: staff alerts
  (415) send to it; nothing else sends to, calls, connects or matches it,
  and it is not 190's connected personal number. It lives in
  `member_whatsapp_numbers` (one row per person per workspace, digits),
  not on `profiles`, because colleagues read each other's profile: owners and
  admins read every row of the active workspace, a person only their own
  (RLS still allows it, but since 2026-12-12 no screen shows it to them:
  the owner had it taken off Profile). The one writer is
  `set_member_whatsapp_number` (an owner or admin of the active
  workspace, for anyone in it, themselves included; blank clears), behind
  PUT `/api/account/members/[id]/whatsapp-number`; GET
  `/api/account/members` returns it as `whatsapp_number`. The screens:
  Members' Add person (a follow-up PUT after the add,
  `lib/settings/add-person.ts`) and Edit details, which owners and admins
  get on every row; its name and email fields only where
  `canEditIdentityOf` (the 167 rule), elsewhere the number alone. The row goes
  when the profile leaves the workspace, by 414's own trigger, not a line
  in 330's `profiles_left_workspace` (a re-run of 330 would drop it).
  `verify-member-whatsapp-numbers.sql`.
- **Guards (migration 265).** Both checks refuse an admin, not the owner,
  for someone another person lowered from admin or owner in the last 7
  days (`member_lately_admin`, read from `workspace_audit`): lowering a
  role must not be the way to a login. `set_member_role`,
  `set_member_active` and `transfer_account_ownership` lock the target
  before reading its role. `profiles_reset_grants` drops the call-review,
  personal-number and department grants when a profile row moves to
  another workspace: a new per-workspace grant on `profiles` joins it.
  `verify-guards.sql`.
- **Admin rules (migration 287).** `remove_account_member` refuses an admin
  (or someone lowered from admin in the last 7 days) to anyone but the owner;
  `canRemoveMember` mirrors the first half. `member_lately_admin_in(person)`
  lists the workspaces where someone else lowered *or removed* them as admin;
  `member_login_held(person, caller)` is what both login checks ask, and only
  the owner of each such workspace is exempt. Never ask it of one workspace.
  A session inserts an `account_invitations` / `api_keys` row only with itself
  as the creator; no UPDATE on the first, only `revoked_at` on the second (a
  column grant: a new session-writable column joins it). The app calls
  `redeem_invitation_token` / `peek_invitation_token`; the hash-taking pair
  has no client grant (321 for anon and authenticated, 353 for service_role
  too; only the wrappers run it), and an older file re-grants it only while
  the wrappers are missing. A verify file that calls the pair as a role goes
  through its own SECURITY DEFINER wrapper (`vt_redeem` / `vt_peek`).
  `verify-admin-rules.sql`, `verify-invitation-lockdown.sql`.
- **Handing over a leaver's work (migration 266)** is
  `/api/account/members/[id]/handover` (GET counts, POST `{ to, what }`) and
  `/api/account/members/left-work`, on `member_work_counts`,
  `member_handover` and `members_left_work` (owner/admin of the active
  workspace, as the caller). `member_work` is the one definition of the
  counts and `member_handover` moves the same rows: company chats of any
  status (the contact follows, 169), open tasks, open deals (`assigned_to`;
  the creator stays), and owned contacts with no assigned company chat,
  together with their unassigned company chats the leaver still owns (368,
  `contact_chats`), so the new holder sees those chats too. Personal chats
  never move. The receiver is live agent and up; unless only tasks move
  or the receiver is an owner or admin, a receiver in another department
  is refused when that department is restricted or when either
  department has its own inbox (368 added the receiver's own inbox). The per-row bells are
  silent under `app.member_handover`: a new bell on an assignment checks it
  too. One `work_handed_over` bell (not to oneself) and one audit row, only
  when something moved. `verify-member-handover.sql`.
  `member_handover_leader` (446) names who takes over when somebody is
  deactivated and restates the department rule above: change both
  (`verify-leaver-to-team-leader.sql` compares them for every pair).
  The same two routes also list the live API keys (`lib/api-keys/made-by.ts`:
  not revoked, not expired) a person made, or those whose maker is deactivated,
  no longer admin or owner, no longer a member, or NULL. The hand-over dialog
  and a roster card show them with Revoke (`DELETE /api/account/api-keys/[id]`);
  nothing revokes a key by itself, an integration may run on one. `keys: null`
  is an unreadable list, not an empty one.
- **The last team (migration 446).** Triggers on `team_members` and `teams`
  keep the last team each person left and who led it (`member_last_teams`, no
  grant: read only through `private.member_leader`); the one on `teams` runs
  before a team is deleted, or an older team would pass for the last one, and
  gives those who had left it its last leader.
  Somebody's leader is whoever leads their team, or their last one, now; else
  who led it when they left; always with a live login, never themselves.
- Client side: `hooks/use-auth.tsx` (profile/account context),
  `hooks/use-can.ts` and `components/auth/require-role.tsx` for gating.
- **What a session writes to chats (284).** `messages_insert` (217's
  `messages_modify`, now INSERT only) takes the caller's own `agent` /
  `sent` row; no session updates or deletes a message or deletes a chat,
  changes a chat's `contact_id` / `account_id`, or opens a personal chat
  off its own number. The guards are SECURITY INVOKER triggers that read
  `current_user`, so FK actions and definer functions pass: never make
  them DEFINER. A new column the send core writes, or a new client write,
  needs `messages_session_guard` changed too; other writes go through the
  service role after the route's own check. Re-apply 284 after 062.
- **The server records sends (323).** A session has no INSERT / UPDATE /
  DELETE on `messages`; on `conversations` only the columns 323 grants (a new
  session write needs its column there and in
  `verify-session-message-writes.sql`). `sendMessageToConversation` asks
  `message_send_allowed` (it restates `messages_insert` and
  `messages_coordinator_insert`: change them together) on the sender's client
  before the gateway, then writes with the service role. Re-apply 323 after 284.
