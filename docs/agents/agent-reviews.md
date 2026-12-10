> Read this file before changing this area.

### Agent reviews (`lib/agent-reviews/*`, `/agent-reviews`, 403, 412, 413)

- **Who.** A *new agent* is any live staff profile (not a bank guest)
  whose `profiles.created_at` is within 30 days. Their *team leader*
  (`teams.leader_user_id` over `team_members`, `agent_review_leads`)
  picks up to **three** of their conversations from those 30 days: a call
  (`calls.user_id`) with a playable recording (`pbx_recording_playable`)
  or a finished transcript, 412, or a chat they wrote in
  (`messages.sender_id`). Readers: the leader, the reviewer, owners,
  admins and anyone with an HR role (`hr_team_members`, 200;
  `agent_review_sees_all`). The agent never reads their own reviews.
  The AI report (`insights`, `ai_coaching`) has no client column grant:
  `agent_review_report` returns it only to a reader of the row who can
  also open the reviewed call (`pbx_can_view_call`) or chat
  (`agent_review_can_open_chat`, a restatement of the 217
  `conversations_select` policy: change one, change both), else NULL.
  The report route asks that same function for a chat (not an RLS read of
  `conversations`), so a reader who sees a chat only through the
  coordinator policy (migration 133) does not get its AI report:
  `agent_review_can_open_chat` restates `conversations_select` only.
- **Never deleted, never changed.** No client role holds a write grant;
  `agent_reviews_no_delete` / `_no_truncate` refuse every role, the
  table owner and the service role included; `agent_reviews_guard_update`
  refuses every UPDATE except clearing the customer-derived AI text.
  No FK cascades into the table (no account, user or call FK), so no
  other delete reaches it. Don't add one.
- **The customer's words.** `insights` and `ai_coaching` come from what
  the customer said: a privacy erasure (`privacy_agent_reviews_erase`),
  a deleted transcript (`call_transcripts_drop_review_words`, which
  covers retention, erasure and deleted calls) and a deleted chat
  (`conversations_drop_review_words`) set them NULL and stamp
  `words_removed_at`. Scores, the leader's notes, who and when stay.
  `agent_reviews_drop_words` is the only place that clears them.
- **Whose review it is.** The export and the erasure match a review by
  the `contact_id` copied onto it *and* by its chat
  (`conversations.contact_id`) or call (`calls.contact_id`) in the same
  workspace. The copy is taken at save time and can never be corrected
  (append-only): `merge_duplicate_contacts` (022) moves the chat to the
  surviving contact, and a call can be linked to its contact later, so
  only the chat or the call still names the customer.
- **No words without a transcript.** `agent_review_create` refuses a call
  (`transcript_gone`) unless its `call_transcripts` row is `done` with a
  body, and holds that row (`FOR SHARE`) until it commits: only the
  transcript's delete clears a call review's words, so a review saved
  after it would keep them for good. A chat review holds its conversation
  (`FOR KEY SHARE`) the same way; a chat already deleted is
  `not_agents_conversation`.
- **Accepted limits.** `reviewer_notes` is the leader's own free text and
  an erasure does not clear it (it may still mention the customer).
  Reviews of a deleted workspace stay: the table has no FK to `accounts`,
  by design (see above).
- **One writer.** `agent_review_create` (service role only, the app
  names the signed-in person as `p_actor`) checks every rule again under
  an advisory lock per agent (the cap of three holds under races).
  Refusal codes are its messages, mapped by `REVIEW_REFUSALS`.
- **The AI part is the AI's.** `/api/agent-reviews/analyse` returns the
  report with a pass (`signature.ts`: HMAC from ENCRYPTION_KEY over the
  person, workspace, agent, conversation and the normalised report, two
  hours); the save route keeps the AI text and score only with a pass
  that matches, so a leader can't edit the AI's score before saving.
- **Reading the words.** A call goes through the call Assistant's
  guarded `call_read` (logs `transcript` in call_access_log first); a
  chat is read on the leader's own client (RLS), only messages from the
  agent's window, labelled Customer / Agent / Colleague / Bot
  (`chat-transcript.ts`). Masked by `transcriptForModel` before the
  model; the Assistant gate and switch apply; purpose and usage mode
  `chat_assist`.
- **Screen.** One nav row in the Team group, `minRole: 'team_leader'`
  plus `hrAlsoVisible` (HR roles); `AgentReviewsLayout` is the server
  guard (team leader and up, or `hr_my_roles()`). `verify-agent-reviews.sql`.
- **Index.** `messages_sender_created_idx` (`sender_id, created_at`,
  partial) serves the candidate list's chat scan; built `CONCURRENTLY`
  like 382's, and 403 refuses to finish over an INVALID one (drop it with
  `DROP INDEX CONCURRENTLY`, then apply 403 again).
- **Calls without a transcript (412).** `agent_review_candidates` offers
  a call whose recording is playable even with no transcript, flagged
  `has_transcript: false`; the analyse route answers 409 `no_transcript`
  for it before any model call. `agent_review_create` needs a finished
  transcript only when the review carries AI text; without it the call's
  recording must be playable (or its transcript readable), else
  `recording_unavailable`. 403 carries 412's two function bodies, so
  re-applying 403 never undoes 412: change both together. The screen's
  order is `pickList`: calls of under a minute last. Both lists sort
  first (`OFFSET 0`) and ask `pbx_can_view_call` /
  `agent_review_can_open_chat` only until 50 pass: at about 3 ms a call,
  asking about every call took 3 s on real data.

#### Automatic AI reviews (413, `lib/agent-reviews/auto-*.ts`)

- **Two promises the owner was given.** A recording goes only to a
  speech-to-text service on our own network: `readAutoReviewSetup` is the
  job's only source of one, and `staysInHouse` refuses any public host
  (`destination: 'own'` is just "not OpenAI"). Only masked text goes to the
  AI: `buildCallAnalysisPrompt` masks it (`transcriptForModel`, which
  starts with `maskSpokenNumbers`). Don't add a path around either.
- **The job** (`runAutoReviews`, automations cron, every 5 minutes, one run
  and one call at a time) picks, claims, writes down, scores and settles
  through `agent_call_reviews_*` on the service role. It reads a transcript
  without a `call_access_log` row because no person sees it; a person opens
  the report through `/api/pbx/calls/{id}/analysis`, which logs first.
- **The sample lives in SQL** (`agent_call_reviews_pick`): completed Dubai
  days, 7 back, the three longest calls of 60 s or more per agent and day. A
  skipped call is replaced, a failed one is not. `auto-types.ts` quotes the
  figures for the screen: change both.
- **`agent_call_reviews` holds no word of a call:** state, score, short
  codes. The text is `call_transcripts` (357) and the report
  `call_analyses` (402, `created_by` NULL), so both go with the recording.
- **Whose fault.** What is not the call's fault (service down, key refused,
  no balance, spend cap, transfer rule) gives the try back and stops the run
  with a pause code the screen shows; what may be the call's counts as a
  try, and three in a row stop the run too. Those calls then wait half an
  hour or more, so `stillFailing` keeps that reason until a call gets
  through: a run with nothing due proves nothing. The codes are in
  `auto-types.ts`; each needs words in the three catalogues.
- **Crashed over this recording, or not there?** A connection that breaks
  off costs the call a try, because `serviceAnswers` asked first: while a
  container starts, Docker resets connections to its port in the same way.
  Before this a recording that crashed the service was first in every run.
- **A restart waits for this job.** Next's exit waits for `after()` work and
  the site is down meanwhile (systemd kills it after 90 s), so the job takes
  `shutdownSignal()`, gives up on the speech service or the AI, and puts the
  call back with its try. Whatever else it comes to wait for must do the same.
- **No transcript of an erased recording.** `call_transcripts_refuse_erased`
  (413) raises the foreign key's 23503, which `transcribeRecording` reads as
  `gone`. Its row locks close the race with an erasure. They are taken as
  every eraser and the legal hold take them, call, then recording, then
  transcript: any other order deadlocks, and it is the erasure that fails.
- **14 days, twice in 413.** `agent_call_review_overview()` counts as failed
  only what `agent_call_review_retry_failed()` still puts back.
- **Times that depend on each other.** A claim lasts 45 minutes (413), the
  single-flight guard as long, and the run's last call must settle within
  it: no call is claimed after 10 minutes, speech gets at most 25, the AI 2.
  Speech also stays under the 30 minutes after which the phone-system step
  takes a `working` transcript for abandoned.
- **The score shown is the first one.** A person may analyse the call again,
  which replaces the report; `agent_call_reviews.score` and the average do
  not move, and the screen says so beside the newer report.
- **Readers:** 403's readers of that agent's reviews, through
  `agent_call_review_overview()` and `agent_call_review_calls()`; no call id
  without `pbx_can_view_call`. Purpose and usage mode `call_review`.
  `verify-agent-call-reviews.sql`.
