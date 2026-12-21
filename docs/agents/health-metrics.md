> Moved verbatim from `CLAUDE.md` (2026-11-22). Read this file before changing this area.

### Health and metrics (`lib/metrics/*`, migration 228)

Port of package 033c and 033f-g. `docs/monitoring.md` is the contract.

- `GET /api/healthz` never touches the database (Docker's HEALTHCHECK
  uses it); `GET /api/readyz` is a 2 s one-row read, 503 with no detail,
  and 503 without a read once `lib/metrics/shutdown.ts`'s `globalThis`
  flag is set (SIGTERM/SIGINT, installed by `instrumentation.ts`).
- `GET /api/metrics`: Prometheus text 0.0.4, `Authorization: Bearer
  METRICS_TOKEN` (>= 32 chars, timing-safe; unset 501). Per process; the
  registry is a `globalThis` singleton because route chunks may each
  bundle the module. Families cap at 500 label sets (then `overflow`).
- Edge refusals are counted at the refusal points (`admitAdmin`,
  `screenWebhook`'s `done`, `rateLimited()` in `lib/api/v1/respond.ts`)
  through `countEdgeRefusal`, which never throws and never changes the
  answer.
- Queue gauges read `hr_automsg_outbox_stats()` (228, service role only,
  counts only) with a 2 s timeout; failure renders `wacrm_outbox_stats_up
  0` only. `startupPosture` reads each integration's own config reader;
  `instrumentation.ts` logs it at start (no refusal, unlike the package).
  `verify-hr-automsg-outbox-stats.sql`.
- Database up to date (`lib/db-schema/*`, migration 462): one marker per
  migration file, where it has an object of its own (a table, else a
  function no other file creates, else a column no other file adds; a
  file without one is "unchecked": `markers.ts`, generated into
  `expected-markers.json` and `supabase/ci/verify-schema-markers.sql` by
  `npm run schema-markers`; `markers.test.ts` fails when either is
  stale). A new migration that restates a function takes the marker away
  from the file that had it. A new
  migration therefore needs `npm run schema-markers` (and `npm run
  ontology`). `schema_markers_present` is service role only and reads
  the catalogue only. `/api/schemaz` is 503 with no detail and cached
  5 min (15 s for an error or `no_check`); it never joins `/api/readyz`.
  Missing 462 reads as `no_check`.
