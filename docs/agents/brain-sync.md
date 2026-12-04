> Read this file before changing this area.

### Brain sync (`lib/brain-sync/*`, migration 384)

The brain repo (`bhoopal66/brain`) publishes one bundle file; a server timer
mirrors it to `BRAIN_BUNDLE_DIR`; an admin previews and applies it from
Settings → AI Agents → Brain. User guide: `docs/brain-sync.md`.

- **Validate before trust.** A bundle is trusted only after `validateBundle`
  (`bundle.ts`, strict: unknown keys refused, limits, bank codes from the
  catalogue, no `LRN-` refs). Nothing reads a bundle field before that.
- **One writer.** `brain_apply_bundle` is the only writer of brain-managed
  state. `diff.ts` predicts what it will do, so a change to one is a change
  to the other. `kb_import`'s rules (approved-answer handling) go with them.
- **Compare-and-set.** Apply passes `p_base_hash`; a mismatch is 409
  `stale`. The route also refuses a bundle whose hash differs from the
  previewed one (409 `bundle_changed`).
- **Two repos.** The contract version is shared with the brain repo
  (`docs/crm-bundle.md` there). A change to the format is a two-repo change.
- **Service role is narrow.** Only the test runner and `summary.index` use
  it. Every route reads through the caller's RLS first, after
  `requireRole('admin')` and `brainSyncAccess(accountId)`.
- **The runner rides the automations cron.** No new `x-cron-secret`
  endpoint (see `flows-automations.md`).
- **A run starts only while the bot can search.** `startBrainTestRun`
  refuses (`search_failing`) when `knowledgeSearchFailing`
  (`lib/ai/simulate.ts`) says the search fails in the way that hands every
  chat over: the same search and the same gate as a reply's, so change the
  gate there, not here. Asked after every other refusal (no embeddings
  call for a run refused anyway). `BrainTestErrorCode` ↔ `TEST_ERROR_KEYS`
  ↔ `AiBrainTests.errors.*` in the three catalogues.
- **AI usage.** `ai_usage_log.mode` `'brain_test'` ↔ 384's CHECK ↔
  `LogAiUsageArgs` ↔ `byMode`. Change all together.
- **No GitHub credential in the app.** The app reads only `BRAIN_BUNDLE_DIR`;
  the mirror script holds the host's git login.
- **Privacy.** `brain_sync_state`, `brain_sync_runs`, `brain_test_runs` and
  `brain_test_results` are in `lib/privacy/data-map.ts` (NOT_PERSONAL).
- **Never log bundle content.**
- **396 restates 384's `brain_sync_snapshot` and `brain_apply_bundle`**
  (adds `bot.escalation_message`). Apply 384 and 396 in order, once;
  re-run 396 after any re-run of 384, or apply loses the field. A change
  to either function now goes in a new migration that restates 396's body.
- Verify file: `supabase/ci/verify-brain-sync.sql`.
