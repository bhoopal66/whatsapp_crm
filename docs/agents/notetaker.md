### Meeting note taker (`lib/notetaker/*`, migration 359)

A workspace's own Vexa server (open source, self-hosted) sends a bot into a
Google Meet meeting; the CRM stores the transcript and its AI writes the
notes. User guide: `docs/notetaker.md`.

- **Settings are server-only.** `notetaker_settings` has no client grant at
  all: `lib/notetaker/settings.ts` reads and writes it on the service role,
  behind `requireRole('admin')` routes. The Vexa key is encrypted by the app
  (`lib/whatsapp/encryption`) and only `hasKey` ever reaches a browser.
  A save that changes `vexa_url` without a new key drops the saved key
  (`dropsSavedKey`, 2026-12-14): the key goes only to the address it was
  entered for, so an admin cannot repoint the address to collect it.
- **Read first, then the service role.** Session routes load the row through
  the caller's RLS client (`sessions/[id]/load.ts`: the sender, or an
  owner/admin of the ACTIVE account) before `startSession` / `stopSession` /
  `refreshSession` touch anything with the service role. A customer named on
  POST must be readable through the caller's RLS.
- **One live bot per meeting code** is the partial unique index
  `notetaker_sessions_one_live`; `startSession` inserts the row before it
  calls Vexa, so two clicks never send two bots. Vexa's `already_there`
  (409) answer is adopted only for the same sender, in the same workspace,
  with an earlier session for the same meeting code inside
  `LIVE_GIVE_UP_MS` (not one itself refused so); anyone else's session ends
  `failed` / `already_there` and never reads a transcript by the code.
  That answer is decided before the row exists and kept on it: a
  first-time sender's row is `status_detail = 'sending'` until Vexa takes
  the request, and a row still so marked (the start died, or its refusal
  could not be written) is never read or stopped by the meeting code; it
  ends `failed` / `interrupted` after a minute and is no earlier try.
- **Statuses** mirror Vexa's (`status.ts` ↔ 359's CHECK; change both).
  `refreshSession` reads by Vexa's meeting id when known (a recurring Meet
  link reuses its code).
- **Notes are claimed once**: `notes_status` goes `none|failed → pending` by
  a conditional update before the AI call; the cron frees a `pending` older
  than 15 minutes. The AI call is `callProvider` purpose `meeting_notes`
  (masked, transfer register); usage mode `meeting_notes` ↔ 359's CHECK ↔
  `LogAiUsageArgs` ↔ `byMode`.
- **Client-safe split**: the screen imports `notes-format.ts`, `status.ts`,
  `transcript.ts` and `ui.ts` only; `notes.ts`, `sessions.ts`,
  `settings.ts` and `vexa.ts` are server code.
- **Background**: `refreshLiveSessions` runs from the automations cron every
  2 minutes, 10 sessions a run, and gives up a bot live for 6 hours.
- **PDPL**: a session with a `contact_id` is exported and erased through
  `privacy_extensions` (`privacy_notetaker_export` / `_erase`).
