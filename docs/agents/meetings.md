> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Video meetings (`lib/meetings/*`, migrations 106, 176)

Staff-only video meetings on Cloudflare Realtime SFU, at `/meetings`.
`docs/meetings.md` is the contract.

- **Staff only.** `canUseMeetings` (viewer and up, never `bank_guest`) gates
  every route through `requireMeetingsUser`; the policies go through
  `current_account_id()`, which is NULL for a guest.
- **Who creates (111).** Team leader and up (`canCreateMeetings`, the
  meetings INSERT policy); agents and viewers only attend.
- **Who sees / manages.** `meeting_can_view`: owner/admin, the host, an invitee,
  or `open_to_workspace` — the last two not while a `meeting_removed_users` row
  names the caller (112: a removal hides the room, its chat and reminders). `meeting_can_manage`: owner/admin or the host. Both
  wrap the shared row checks `meeting_row_visible` / `meeting_row_manageable`,
  which the table policies call with their own columns (a STABLE function
  would not see the row an INSERT … RETURNING is writing).
- **Participants are service-role writes.** `meeting_participants` has no client
  write grant; the routes check `meeting_can_view` through the caller's RLS
  client first, then write on `supabaseAdmin()`.
- **A seat needs a live staff profile of the meeting's account.** Cloudflare
  knows no members: deactivating or removing one closes and cuts their seats
  (`cutMemberSeats`), `runSeatAccessSweep` (automations cron, every minute)
  catches the rest, and the room ends itself when heartbeat/state still answer
  401/403 ten seconds on (`REFUSED_FOR_MS`).
  `sfu/tracks` and `sfu/renegotiate` read the seat again after Cloudflare
  answers (`seatClosedMeanwhile`): a cut only closes the tracks it can list.
- **The SFU secret is server-only.** `CLOUDFLARE_CALLS_APP_ID` / `_SECRET` are
  read at request time in `sfu.ts`; unset means meeting CRUD works and join and
  the `sfu/*` routes answer 503 `meetings_not_configured`. The browser only
  talks to `/api/meetings/[id]/sfu/*`.
- **One Cloudflare app serves every workspace**, so `sfu-rules.ts` confines a
  caller: local track names start `<participantId>:` + audio|video|screen, a
  pull must name the session of a *present* participant of the same meeting,
  `autoDiscover` is refused.
- **Presence is derived.** "Live" is not stored: heartbeat every 20 s
  (`HEARTBEAT_INTERVAL_MS`), present if not left and seen within 60 s
  (`PRESENCE_WINDOW_MS`); change both ends together.
- **Terminal statuses live in `meetings_guard`** (every writer): `ended` and
  `cancelled` never reopen, `ended_at` is trigger-owned, and entering either
  closes every open participant row. `account_id` and `host_user_id` are
  frozen.
- **Bells.** An invite inserts a `meeting_invite` notification
  (`meeting_invitees_notify`, 278's body, not for yourself). A scheduled
  meeting's new time inserts `meeting_update` and its cancellation
  `meeting_cancelled` (278's `meetings_notify`): to its live invitees, not
  the actor and not a removed person, and nothing once it has started (an
  update) or is over (a cancellation). Times are the account's
  (`calendar_time_label`). 106 rewrites
  `notifications_type_check`, so a later type edits that list from 106.
- **Network.** STUN only (`MEETING_ICE_SERVERS`); `Permissions-Policy` and the
  CSP `connect-src` (`rtc.live.cloudflare.com`) carry the camera, microphone,
  display-capture and Cloudflare origins. `verify-meetings.sql`.
- **Names in a call (449).** `profiles` holds only whom the viewer may see
  (`auth-roles.md`), and a person in the call must still have a name. So every
  part of the room reads `useCallPeople`
  (`components/meetings/session/use-call-people.ts`), never
  `useWorkspaceMembers`: the staff list first, then `meeting_people(id)`,
  which names everybody who took a seat, and the host, to somebody with an
  open seat only. The layer that holds the call asks for it
  (`useLoadCallPeople`), and a join or leave notice waits for the name. The
  lobby, the meeting lists and the attendance keep to the rule: "Colleague".
- **The session owns the call (meetings v3).** The room is a page, but the
  engine lives in the dashboard shell (`MeetingSessionProvider`,
  `components/meetings/session/*`, pure `lib/meetings/session/*`). No route
  or page may detach or tear down a live call; moving between pages must
  not leave it. One meeting per tab. Only one tile-size reporter feeds the
  engine at a time (the room, the float or the pop-out, never two).
- **Speaker levels come from `getStats`** (`inbound-rtp.audioLevel`).
  Cloudflare's SFU negotiates no ssrc-audio-level header, so
  `getSynchronizationSources()` carries no level. Don't go back to it.
- **Fullscreen is on `document.documentElement`**: element fullscreen hides
  every portal. The room root goes `fixed inset-0` while fullscreen. The
  room is dark in both themes (`data-mode="dark"` on the root and on
  portalled content).
- **Background effects fail closed** (`lib/meetings/effects`, MediaPipe,
  loaded only on pick). If the effect cannot run the camera turns off; the
  raw camera is never sent. Keep `sendable()` (may this track go out) apart
  from `outgoing()` (what goes out), both in `hooks/use-meeting-call.ts`. Wasm is copied by
  `scripts/copy-meeting-effects.mjs` (`prebuild`/`predev`) to a folder named
  after the package's version: a CDN (Cloudflare caches by file extension,
  `.js` among them) or a browser may hold one of the two files for a day,
  and the loader of one version cannot start the engine of another.
  A MediaPipe update therefore sets `ENGINE_VERSION` (`processor.ts`;
  `effects.test.ts` fails until it does) and is checked in a real browser:
  the effect starts, and nothing goes to `odml.pa.googleapis.com`.
  MediaPipe's logging is blocked (`block-logging.ts`).
- **Recording flag first.** A host records locally; nothing is uploaded.
  The recording flag is set on the server before recording starts, and a
  failure there means nothing is recorded. A reconnect leaves with
  `reconnecting: true` and keeps the flag; a real leave by the recorder
  clears it.
- **The lobby has no realtime channel.** It opens on joining, so the lobby
  re-reads the row every 5 s (`refreshLobby`). Quietly: notices wait for the
  room, so a lobby row that queued them would play them all on joining.
- **Pre-176 tolerance.** Without migration 176 the room still works; lock,
  recording and notes answer as unavailable and the UI says so. Keep that
  fallback when touching those routes. `verify-meeting-host-tools.sql`.
- **Instant meetings lapse** after 10 minutes empty, seen empty by two passes
  in a row (`lib/meetings/lapse.ts`, the automations cron): after an outage
  every live meeting looks empty until its first heartbeat.
- **Invite pop-up.** `InviteRinger` (`lib/meetings/invite-ring.ts`, pure)
  turns a realtime `meeting_invite` row into the shell's ringing card
  (`meeting-invite-card.tsx`): instant meetings ("Starting now", 278's
  body, pinned by a test) and meetings someone is in, nothing else. The
  tone is laid on the audio clock up front and is finite, so a frozen tab
  can't ring on. Not now marks the row read, which is what closes the
  card on other tabs. A row of another workspace is never checked against
  `/api/meetings/[id]`: it would answer 404. Two Web Locks: tabs queue for
  an exclusive ring lock, never `ifAvailable` (a release is async, so a
  restart would lose to its own lock), and a meeting lives in one tab, so
  every tab in a call holds a shared busy lock a ring must get past. Only
  the ring lock is ever stolen, to cut off a ring already going: tabs
  stealing the busy lock from each other left a live call unprotected.
- **A failed publish keeps its transceiver** (`spares`) for the retry, and a
  null `mid` is never sent: stopping it and adding another leaves the new
  one with no mid in Chrome. A 410 or two refusals in a row (`sfuRefusal`;
  the routes pass Cloudflare's 4xx on as `sfuStatus`), a description that
  throws or a failed rollback rejoins under `admitPullRejoin`, after a
  heartbeat so a seat moved to another tab is not taken back. The last
  m-line is never stopped (max-bundle): it goes `inactive`, closed by force.
