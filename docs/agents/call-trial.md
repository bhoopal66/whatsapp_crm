> Read this file before changing this area.

### Call analysis trial (`lib/call-trial/*`, `/reports/call-trial`, 448)

The product owner's trial of Together AI (2026-12-17): Whisper Large v3 and
a chat model on the recorded calls of two people, to see quality and cost.
**"Keep this separate from what we have"** is the rule everything here
follows; `docs/call-trial.md` is the operator's side.

- **Apart from everything else.** It reads `calls` and `call_recordings` and
  writes only its own two tables, `call_access_log` and the transfer
  register. It never writes `call_transcripts`, `call_analyses` or
  `ai_usage_log`, never uses the workspace's AI keys or
  `generateReply`, and the automatic call reviews (413) never use it: their
  promise that audio stays on our own network holds. It borrows three pure
  things: `parseCallAnalysis` and the stored-report readers
  (`lib/call-analysis/report.ts`), the prompt's facts and rules
  (`lib/call-analysis/prompt.ts`), and the number masking.
- **Admins only, three times.** The page's layout (`AdminOnlyLayout`), every
  route (`requireRole('admin')`), and the tables: no client role holds any
  grant on them, so there is no RLS path to the words. All reads run on the
  service role after the role check, always with the active workspace's id.
- **The key** is in `call_trial_settings`, encrypted by the app. No route
  returns it, not even its last characters. `togetherOrigin()` is the only
  address it goes to; `TOGETHER_API_URL` is honoured for loopback only.
- **Nothing is sent by a press of Start alone.** Start queues
  (`call_trial_queue`: the candidates, all or none, so two starts at once
  cannot pass `TRIAL_MAX_CALLS`); the open page then asks for one step at a
  time (`POST /api/call-trial/step`, three workers in `runner.ts`). No cron
  works on it, so a closed page sends nothing more. `pageRun` holds that a
  left page starts nothing either, also when its Start only then answers,
  and reads everything again at the end of a run: steps of an earlier visit
  change calls this run is never told of.
- **One step** (`run.ts`): claim → `pbx_recording_playable` → `assertAiTransfer`
  (`together`) → download → send → save. In that order: nothing is read from
  storage or sent before the transfer rule agreed. A step has 88 s, inside
  the route's 100.
- **The claim** (`call_trial_claim`, SKIP LOCKED) counts `attempts` up, and a
  step saves only where the status and `attempts` are still what it took.
  So a recording erased meanwhile (the trigger `call_recordings_drop_trial`
  moves the row on) or a later claim of the same call is never written
  over. Keep both conditions in `settle`. After an answer Together bills
  for (`settleBilled`), an erased call still gets its figures, never words.
- **Two kinds of failure.** `ACCOUNT_FAILURES` (key, credit, access, model)
  would meet every call: the step gives its call back as it was and the run
  stops with the reason. A withdrawn model is told by Together's error code,
  which can come under 400 as well. Everything else belongs to the call: three tries,
  20 and 40 s apart, then `failed`. `CALL_ERRORS`, `STOP_REASONS` and the
  texts `CallTrial.errors` / `run.ends` go together (tests check both).
- **What it costs is worked out here** (`prices.ts`), from Together's list
  prices: its answers carry no price. A billed answer that could not be
  used still counts (`no_speech`, `bad_answer`). The averages per call and
  per minute are over calls that are through, so they hold during a run.
- **The words** (`lines`, `insights`, `coaching`) are read only by
  `readTrialWords`, after `logRecordingAccess(…, 'transcript')`, for a call
  the admin can see (`visibleCall`). `ROW_COLUMNS`, the page's list, names
  none of them. They never go into a log, an error or a notification;
  `together.ts` logs the HTTP status and Together's own error code only.
- **Erasure.** The row cascades with the recording; `erased_at` clears the
  words and keeps the figures; `privacy_call_trial_export` / `_erase` are
  registered in `privacy_extensions`.
- **Together's speech API**, as read on 2026-12-17: the `model` field goes
  before the file; without `language=auto` it takes every call for English;
  `diarize` with `min_speakers`/`max_speakers` 2 gives `speaker_segments`.
  `lines.ts` reads the answer as untrusted input and caps it.
