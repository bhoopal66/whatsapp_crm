# Meeting note taker (Vexa)

A note-taker bot joins your Google Meet meetings, transcribes them, and the
CRM's AI writes the notes: a summary, key points, decisions and action items
with owners. The bot is [Vexa](https://github.com/Vexa-ai/vexa) (open source,
Apache-2.0), which you run on your own server, so meeting audio never goes to
a note-taking company.

## How it works

1. Someone opens **Meeting notes** in the sidebar, pastes the Google Meet
   link and presses **Send note taker**.
2. The CRM asks your Vexa server for a bot. It joins the meeting as a guest
   with the bot name you chose; **admit it from the lobby**.
3. While the meeting runs, Vexa transcribes it. The CRM checks every
   2 minutes (the automations cron), or now with **Refresh**.
4. When the meeting ends (or someone presses **Stop note taker**), the CRM
   saves the transcript and writes the notes with the workspace's own AI
   (Settings → AI). Nothing said means no notes and no AI call.

Who sees what: the person who sent the note taker sees their sessions;
owners and admins see every session of the workspace. A session can be
linked to a customer (API `contactId`); it is then part of that customer's
PDPL export and is deleted by their erasure.

## Set up Vexa (once)

On a Linux server with Docker (Vexa's docs target Ubuntu 24.04 and Docker
v26+):

```bash
git clone https://github.com/Vexa-ai/vexa.git && cd vexa
make all
make bot
```

Transcription is a separate unit (`deploy/transcription`): with a GPU,
`docker compose up -d`; without one,
`docker compose -f docker-compose.cpu.yml up -d` (slower, fine for short
meetings). Point the main stack at it in `deploy/compose/.env`
(`TRANSCRIPTION_SERVICE_URL`, `TRANSCRIPTION_SERVICE_TOKEN`). Without a
transcription service Vexa refuses to send a bot, and the CRM says so.

Create a user and a key with Vexa's admin API (the admin token is in
`deploy/compose/.env`):

```bash
curl -X POST http://<vexa-host>:18057/admin/users \
  -H "X-Admin-API-Key: $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"email":"crm@your-company.example","name":"CRM","max_concurrent_bots":3}'
curl -X POST http://<vexa-host>:18057/admin/users/<id>/tokens \
  -H "X-Admin-API-Key: $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"scopes":["bot","tx"]}'
```

The second call answers a `token` (it starts with `vxa_`), shown once.

## Connect the CRM

1. Apply `supabase/migrations/359_meeting_notetaker.sql`.
2. Settings → **Note taker** (owners and admins): turn it on, enter the Vexa
   API address (the gateway, port `18056` by default, e.g.
   `https://vexa.example.com:18056`), paste the `vxa_` key, choose the bot
   name, **Save**, then **Test connection**.
3. Make sure something pings `GET /api/automations/cron` (it already does if
   you run automations); it refreshes live bots every 2 minutes.

The CRM server must reach the Vexa address. The key is encrypted by the app
(`ENCRYPTION_KEY`) and is never sent back to a browser. The key belongs to the
address it was entered with: saving a new address without typing the key
again removes the saved key, so the key is never sent to a server it was not
entered for. Enter the key again whenever you change the address.

## Good to know

- **Consent.** Tell the people in a meeting that it is transcribed before
  you admit the bot.
- **Recurring meetings.** A daily meeting often reuses one Meet link. The
  CRM reads each meeting's transcript by Vexa's meeting id, so each day's
  notes stay apart. One bot per meeting link at a time.
- **The AI.** Notes are written by the workspace's AI key (Settings → AI),
  through the AI transfer register (purpose `meeting_notes`), with phone
  numbers and other identifiers masked first; spend shows under AI usage →
  Meeting notes.
- **Limits.** Google Meet only for now. A bot live for six hours is given up.
  Vexa's webhooks are not used (its docs say they are not finished); the CRM
  polls instead.
