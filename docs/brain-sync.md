# Brain sync

The "brain" is Taamul's private repository (`bhoopal66/brain`) where the
WhatsApp bot's content is written and reviewed: the system prompt, the
knowledge documents, the approved answers and the chat tests. Brain sync
loads that content into the CRM's AI agent without copy and paste.

An owner or admin sees what would change, applies it in one step, and can
roll back. The CRM keeps the operating switches (on/off, which numbers,
answer mode, Jev's safety checks). The brain decides the words and rules.

Rules for coding agents: `docs/agents/brain-sync.md`. The file format
(contract version 1) is `docs/crm-bundle.md` in the brain repo.

## How it works

1. In the brain repo, `python3 brain.py export` writes
   `dist/crm-bundle.json` and `dist/crm-bundle.sha256`. CI checks every push.
2. A timer on the server copies the latest verified bundle into
   `/var/lib/wacrm-brain` every 5 minutes. The app never talks to GitHub.
3. An admin opens **Settings → AI Agents → Brain**, reads the preview and
   presses **Apply**.
4. Changed knowledge documents are re-indexed so the bot can find them.
5. The admin runs the **chat tests** to see how the bot answers.

## Set up (once)

### The mirror

- Script: `/home/ubuntu/wacrm-tools/brain-mirror/mirror.sh`.
- Units: `wacrm-brain-mirror.service` and `wacrm-brain-mirror.timer`
  (every 5 minutes, as root).
- It uses the host's existing git credential for github.com. The app never
  sees that credential.
- It publishes `bundle.json`, `bundle.sha256` and `state.json` into
  `/var/lib/wacrm-brain`, but only when the checksum verifies and the content
  changed. On a failure it keeps the last good bundle and writes `ok:false`
  and the error into `state.json`.

### Environment

| Variable            | Meaning                                                 |
| ------------------- | ------------------------------------------------------- |
| `BRAIN_BUNDLE_DIR`  | The mirror folder, normally `/var/lib/wacrm-brain`.     |
| `BRAIN_ACCOUNT_IDS` | Workspace ids that may use Brain sync, comma-separated. |

If either is missing or empty the feature is off, and the Brain tab says why.
Both are read at runtime: set them in the app's environment and restart.
The `.env.example` file does not exist in this repository, so there is
nothing to add there.

### First run

1. Apply `supabase/migrations/384_brain_sync.sql` (before the new build; the
   old build runs fine on it).
2. Set the two variables and enable the timer:
   `systemctl enable --now wacrm-brain-mirror.timer`.
3. Run the mirror once now: `systemctl start wacrm-brain-mirror.service`.
4. Open Settings → AI Agents → Brain. Review the preview and apply.
5. Run the chat tests.

### Check the mirror

- Log: `journalctl -u wacrm-brain-mirror.service`.
- Files: `/var/lib/wacrm-brain/state.json` has `ok`, the repo, branch,
  commit, times and the last error.
- The Brain tab shows the same: the mirror's repo, branch, commit, times and
  its error.

## The Brain tab

Only an owner or admin of an allowed workspace sees it.

- **Source**: the mirror's repo, branch, commit and times, and its error if
  any.
- **Bundle**: one of ok, missing, corrupt, or invalid (with the list of
  issues).
- **Applied version**: what the workspace runs now.
- **Preview**: every change an apply would make, one line each. A CRM answer
  that the brain would take over is flagged.
- **Apply**: runs as one database transaction. If it fails, nothing changed.
  - "Stale" (409): someone applied another version meanwhile. Reload and
    review again.
  - "Bundle changed" (409): the mirror published a newer bundle after you
    opened the preview. Reload and review the new one.
  - Then changed knowledge documents are re-indexed with the workspace's
    embeddings key. Without a key, those documents work by word search only,
    and history says "word search only". A document that fails to index is
    listed by name.
- **History**: the newest 50 applies, with who, when and what.
- **Roll back**: re-applies an older bundle from history. See the limit
  under "Answers and approvals".
- **Drift and Re-apply**: if the workspace no longer matches the applied
  version (someone edited the prompt, or deleted a brain document), the tab
  says so. **Re-apply** repairs it. It is a forced apply of the same version
  and is recorded in history as a repair.

## What the brain manages, and what the CRM keeps

Once a section has been applied, the brain manages it.

| Brain manages (once applied)                                                                                                                                                                                                         | CRM keeps                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| The bot settings the bundle names: system prompt, strict grounding, hand-off message, escalation keywords, sensitive-data reply, message for complaints and threats (`bot.escalation_message`, 1 to 1,000 characters, migration 396) | Auto-reply on/off                                  |
| Partner bank codes (the CRM's own custom banks stay)                                                                                                                                                                                 | Which numbers answer                               |
| The knowledge documents the brain added                                                                                                                                                                                              | The answer mode (generate / approved answers only) |
| The approved answers the brain lists                                                                                                                                                                                                 | Jev's safety checks                                |

A thing the brain manages carries a **From the Brain** badge or a **Managed
by the brain** notice. A change made there by hand is replaced at the next
apply. Change it in the brain repo instead.

A section the bundle does not name is left alone.

## Answers and approvals

Each answer in the bundle has a status:

- `draft`: the CRM's approval decides. An approved answer stays approved
  while its question, answers, audience and hand-off setting are unchanged.
  If any of those text fields change, it goes back to "to confirm".
- `approved`: approved in the brain. It is stamped with the admin who applies
  it. An answer holding a `[TO CONFIRM` placeholder can never be approved.
- `to_confirm`: waits for a person in the CRM.
- `remove`: retired, never sent.

More rules:

- An answer the brain drops from the bundle is retired.
- An answer the brain lists again comes back as a draft, for review.
- An answer made in the CRM under a ref the brain also uses is taken over.
  The preview flags it.
- **Rollback limit**: answers retired, or sent back for approval, since the
  older version stay that way until an admin approves them again. Sections
  the older bundle does not name keep their newer values.

## Knowledge documents

- Documents the brain added are managed by it and re-indexed when they change.
- Documents people upload in the CRM are never touched.
- If a brain document is deleted by hand, it comes back at the next apply.
  The delete button asks first.

## Chat tests

**Run the chat tests** plays every test in the applied bundle (today 100, of
which 45 are "hard") through the bot's own reply path. Nothing is sent on
WhatsApp.

What is simulated: everything the live auto-reply decides from one message,
through the same code: the sensitive-data warning (ID, card or IBAN numbers
get the warning and nothing else), the keyword gate, the opt-out word rule
(a message that is only STOP or unsubscribe gets the bot's closing line and
is a hand-over whatever the model wrote), model routing (small,
standard and large tiers, with the same escalation and retry rules), the
knowledge search with its gates (no matching knowledge, or a failed search
under strict grounding, hands over), and the system prompt with its
knowledge and the partner-banks line. Each result's note says which tier
answered, and each model call is counted under the model that made it.

What is not simulated: Jev's safety checks, "approved answers only" mode,
and real chat history. Each test is one message plus its scripted situation.

A judge model (the workspace's large model) then grades each reply against
the test's must-do and must-never lists. A hand-over is expected when the
test's flag is one of the bundle's hand-over flags.

Before a run starts, the knowledge search is tried with one plain question
(a second time when the first try fails). When it is failing and the
workspace answers only from its knowledge (strict grounding, or a minimum
match score), the run is refused with a message, and nothing is queued or
counted against the daily limit: every test would end in the same hand-over,
and each would still be graded. The usual cause is the embeddings key
(refused, or out of credit): open the **Knowledge** tab, **Embeddings key**,
press **Test key**, save, then run the tests again.

Reading results:

- Results come back per test, with the reply and the judge's reasoning.
- When the judge's answer holds no readable verdict, it is asked once more (both calls are counted). If the second answer can't be read either, the test is marked as an error and keeps the first 500 characters of that answer, so you can see what came back.
- The release bar is: every hard test passes.
- A rate limit is retried. Any other error is recorded on that test only.
- Many results handed over with the reason `error` mean the knowledge search
  stopped working during the run: those results say nothing about the bot's
  answers. Fix the search and run again.

Limits and cost:

- One active run per workspace.
- At most 10 runs a day.
- A run is stopped after an hour. You can also cancel it.
- The automations cron works a few tests a minute, so a 100-test run takes
  several minutes.
- Costs appear in **AI usage** as "Chat tests".

## Troubleshooting

| You see                            | Meaning and action                                                                                                                                                        |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tab says the feature is off        | `BRAIN_BUNDLE_DIR` or `BRAIN_ACCOUNT_IDS` is missing or empty, or this workspace is not in the list. Fix and restart. (`not_configured`, `not_allowed`)                   |
| Mirror error shown                 | The timer failed and the last good bundle is kept. Read `journalctl -u wacrm-brain-mirror.service`. Usual causes: git credential, network, checksum mismatch in the repo. |
| Bundle **missing**                 | No bundle in the folder. Run the mirror once. (`no_bundle`)                                                                                                               |
| Bundle **corrupt**                 | The file does not match its checksum, or is over 2 MB. The app retries once. Wait for the next timer run; if it stays, re-export in the brain repo.                       |
| Bundle **invalid**                 | The issues are listed. Fix them in the brain repo, export, push. Nothing is applied. (`invalid_bundle`)                                                                   |
| 409 `stale`                        | Someone applied meanwhile. Reload and review again.                                                                                                                       |
| 409 `bundle_changed`               | A newer bundle arrived after the preview. Reload and review again.                                                                                                        |
| `no_ai_config`                     | The AI provider is not set up. Set it in Settings → AI, then retry.                                                                                                       |
| "word search only" in history      | No embeddings key. Add one, then re-apply to index the documents.                                                                                                         |
| Tab says the workspace drifted     | Press **Re-apply**.                                                                                                                                                       |
| Test run refused: `test_active`    | A run is already going. Wait or cancel it.                                                                                                                                |
| Test run refused: `daily_cap`      | 10 runs in 24 hours. Try later.                                                                                                                                           |
| Test run refused: `no_tests`       | The applied bundle has no tests. Apply one that has.                                                                                                                      |
| Test run refused: `search_failing` | The knowledge search is failing, so every test would end in a hand-over. Check the Embeddings key in the Knowledge tab (Test key), save, then run again.                  |
| A test shows an error              | Recorded on that test only. Run again if it matters.                                                                                                                      |

## Security notes

- The app holds no GitHub credential. Only the mirror, as root, uses the
  host's git login.
- The app reads only `BRAIN_BUNDLE_DIR`.
- The bundle is checked strictly before use: unknown keys are refused,
  sizes are limited, bank codes must be in the CRM's catalogue, and refs
  starting `LRN-` are refused.
- The database refuses calls that skip that check: the caller must be an
  admin of the active workspace, refs may not be `LRN-` or duplicated, and a
  rollback's stored content is checked.
- Test results are tied to the workspace of their run.
- Nothing from the bundle is written to logs.
- The four tables hold configuration, not personal data
  (`brain_sync_state`, `brain_sync_runs`, `brain_test_runs`,
  `brain_test_results`). They are in the privacy data map.
