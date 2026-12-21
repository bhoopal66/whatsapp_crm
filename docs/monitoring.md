# Monitoring: health checks and metrics

Three endpoints for whoever runs the server: a load balancer, Docker,
Uptime Kuma, Prometheus. Port of the outside package's 033c (health) and
033f–g (metrics), fitted to this app. None needs a signed-in user.

## Health checks

| Endpoint           | Answers                                                                                               | Use it for                                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/healthz` | `200 {"ok":true}` while the app process is serving. Never touches the database.                       | Liveness: restart the container only when this fails. Docker's `HEALTHCHECK` (Dockerfile and `docker-compose.yml`) calls it. |
| `GET /api/readyz`  | `200 {"ok":true}` when the database answers a one-row read within 2 seconds, else `503 {"ok":false}`. | Readiness: send traffic only when this passes. The reason for a 503 is in the server log, never in the answer.               |

Both answer `Cache-Control: no-store` and carry no data about the
workspace, so they are safe to leave open.

## Is the database up to date?

Migrations are applied by hand, and the ledger (migration 364) records
only what `scripts/apply-migrations.sh` applied, so a file applied by hand
or skipped left no trace. The app now asks the database itself. Each
migration file has a marker, one object only that file creates (a table,
else a function no other file creates, else a column no other file adds),
generated from
`supabase/migrations` into `src/lib/db-schema/expected-markers.json`
(`npm run schema-markers`; a test fails when it is stale). The service
role asks `schema_markers_present` (migration 462, catalogue reads only)
which markers exist.

- **Settings → System → Database** (admins) shows whether the database is
  up to date and lists each missing file, oldest first. Refresh asks
  again.
- **`GET /api/schemaz`** answers `200 {"ok":true}` when nothing is missing,
  else `503 {"ok":false}` (a file is missing, 462 itself is not applied,
  or the check failed). No session and no detail. A good answer is kept
  for five minutes, an error or a missing 462 for 15 seconds; callers that
  arrive while a check runs share it. It is separate from `/api/readyz` on purpose: a missing
  migration should alert someone, not take the instance out of a load
  balancer.
- The Uptime workflow (below) asks it too.

A file that only restates functions, grants or policies, or whose
functions a later file creates again, has no object of its own to look
for; those are counted as "nothing to check" and cannot be confirmed
this way (at 462, 335 of 449 files are checked and 114 are not; the
panel shows the number). The Migrations workflow's check asks as the
service role, as the app does. The Migrations workflow replays the whole stack on
a clean database and runs `supabase/ci/verify-schema-markers.sql`, so a
marker the stack does not leave behind fails CI rather than showing a
file as missing that is not.

From the first `SIGTERM` or `SIGINT` the server receives, `/api/readyz`
answers `503 {"ok":false}` without asking the database. Next's own signal
handler closes the listening socket in the same moment, so a probe that
arrives after the signal is refused rather than answered: only a request
already open (or on a kept-alive connection) sees the 503. It is not a
drain window. A real one would need `NEXT_MANUAL_SIG_HANDLE` and a delay
before the server closes, which this app does not do. `/api/healthz` is
unchanged.

Every CI run also writes a CycloneDX SBOM of the npm dependencies
(`npm sbom`) and keeps it as the `sbom-cyclonedx` workflow artifact.

## An alert when the site is down

`.github/workflows/uptime.yml` asks `/api/readyz` from outside every 15
minutes (three tries), then `/api/schemaz` the same way, and fails when
either does not answer 200; GitHub then
e-mails whoever last edited the schedule. It is off until the repository
variable `UPTIME_URL` is set to the site's address (Settings → Secrets and
variables → Actions → Variables). GitHub may start a scheduled run some
minutes late, so this is a safety net, not a pager.

## Free disk space

The app does not watch the server's disk; whoever runs the server must.
Two things break before the disk is full. The database refuses writes
when it cannot extend a file. And under 2 GB free, Chrome deletes the
saved WhatsApp login of numbers linked on an OpenWA gateway that shares
the disk, and they are logged out at their next reload
(`docs/openwa.md`, **Keep at least 10 GB of disk free**). Alert at 10 GB
free, not at "almost full".

Settings → System → Server monitor shows the free space of every listed
volume to owners and admins once it is switched on
(`docs/server-monitor.md`). It shows; it does not alert.

## What staff browsers report

Two lines in the server log, nothing stored:

- `[client-error] <kind> <path> user=<first 8 of the id> <class>: <message> | <frames>`:
  a screen broke in a signed-in person's browser (an error screen, or an
  error nothing caught). Nothing typed or received is in it: the path has no
  ids and no query, and an error's own words are kept only when they are a
  sentence the browser engine or React writes itself ("Cannot read
  properties of undefined (reading 'map')"), else `(message withheld)`; the
  browser and the server apply the same rule. The same break is logged once
  per ten minutes with how often it was held back; network losses and
  browser extensions are left out.
- `[csp] <rule> would block <origin> on <path>`: what the
  Content-Security-Policy (still report-only) would have blocked, once per
  six hours each. When nothing of ours has shown up for a couple of weeks,
  the header in `next.config.ts` can be enforced.

## Metrics

`GET /api/metrics` serves the Prometheus text format (0.0.4).

- **Off until set.** Set `METRICS_TOKEN` (at least 32 characters, e.g.
  `openssl rand -hex 32`) and restart. Unset or shorter: `501
not_configured` (a shorter one is logged once, without its value).
- **Token.** Send `Authorization: Bearer <METRICS_TOKEN>`. Missing or
  wrong: `401 unauthorized`. The comparison is timing-safe; wrong tokens
  do not count toward the sign-in lockout.
- **Per process.** Each server process answers for itself. Counters start
  at zero when the process starts; use `rate()` / `increase()`.

| Metric                                   | Type    | Meaning                                                                                       |
| ---------------------------------------- | ------- | --------------------------------------------------------------------------------------------- |
| `process_uptime_seconds`                 | gauge   | seconds since this process started                                                            |
| `process_resident_memory_bytes`          | gauge   | resident memory                                                                               |
| `nodejs_heap_used_bytes`                 | gauge   | V8 heap in use                                                                                |
| `nodejs_eventloop_lag_p99_seconds`       | gauge   | p99 event loop delay since the previous scrape                                                |
| `wacrm_edge_refusals_total{kind}`        | counter | requests or events edge security turned away (below)                                          |
| `wacrm_outbox_stats_up`                  | gauge   | 1 when the HR automated-message queue could be read for this scrape, else 0                   |
| `wacrm_outbox_rows{state,channel}`       | gauge   | HR automated messages by status (`queued`, `held`, `sent`, `failed`, `cancelled`) and channel |
| `wacrm_outbox_held_rows{reason,channel}` | gauge   | held messages by reason, e.g. `channel_not_connected` on `sms`                                |
| `wacrm_outbox_oldest_queued_age_seconds` | gauge   | age of the oldest queued message (0 when none)                                                |
| `wacrm_outbox_terminal_failed`           | gauge   | messages failed for good                                                                      |
| `wacrm_inbound_queue_stats_up`           | gauge   | 1 when the inbound WhatsApp queue could be read for this scrape, else 0                       |
| `wacrm_inbound_queue_pending`            | gauge   | inbound WhatsApp events recorded and not processed yet                                        |
| `wacrm_inbound_queue_dead`               | gauge   | inbound WhatsApp events given up on after every retry (kept 14 days)                          |
| `wacrm_inbound_queue_oldest_pending_age_seconds` | gauge   | age of the oldest unprocessed inbound event (0 when none)                                     |
| `wacrm_customer_documents_stats_up`      | gauge   | 1 when the customer document copies could be read for this scrape, else 0                     |
| `wacrm_customer_documents_failed`        | gauge   | customer documents whose copy to the NAS failed for good                                      |
| `wacrm_customer_documents_oldest_pending_age_seconds` | gauge   | age of the oldest document waiting for its copy (0 when none)                                 |
| `wacrm_integration_configured{name}`     | gauge   | 1 when an optional integration is configured                                                  |
| `wacrm_integration_unverified{name}`     | gauge   | 1 when a configured integration runs on an untested wire format (RCS, SMS)                    |

`wacrm_edge_refusals_total` kinds:

| kind                     | Counted when                                                         |
| ------------------------ | -------------------------------------------------------------------- |
| `signin_locked`          | a sign-in is refused because the IP or account is locked (423)       |
| `signin_rate_limited`    | a sign-in is over its IP or user limit (429)                         |
| `api_rate_limited`       | a public API key is over its budget, or its IP is locked out (429)   |
| `webhook_ip_limited`     | a webhook delivery from an IP over its limit (answered 200, dropped) |
| `webhook_sender_limited` | a message from a sender over its rate (kept, no automations)         |
| `webhook_duplicate`      | a redelivered webhook event (already processed)                      |
| `webform_rate_limited`   | a public web form request is over a per-IP, per-form limit (429)     |
| `webform_origin_refused` | a web form post or preflight from a site not on the form's list (403) |
| `webform_too_large`      | a web form body over 8 KB (413)                                      |
| `webform_honeypot`       | a web form post with the hidden field filled (answered as success)   |
| `webform_not_found`      | a web form token that is malformed, unknown or switched off (404)    |

The queue figures come from `hr_automsg_outbox_stats()` (migration 228,
service role only): counts across every workspace, never a customer, an
id or a message text. If the database does not answer within 2 seconds,
only `wacrm_outbox_stats_up 0` is shown for the queue and the rest of the
page still answers.

The inbound queue figures come from `webhook_inbox_stats()` (migration 264)
under the same rules; `wacrm_inbound_queue_stats_up 0` also means 264 is not
applied, so inbound messages are not durable.

The customer document figures come from `customer_documents_stats()`
(migration 316) under the same rules: a copy to the NAS that failed for good
tells nobody else. `wacrm_customer_documents_stats_up 0` also means 316 is
not applied.

### Prometheus

```yaml
scrape_configs:
  - job_name: taamul-connect
    metrics_path: /api/metrics
    scheme: https
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/taamul-metrics-token
    static_configs:
      - targets: ['crm.example.com']
```

Suggested alerts (starting points; tune to your traffic):

| Alert                     | Expression                                                            |
| ------------------------- | --------------------------------------------------------------------- |
| Queue unreadable          | `wacrm_outbox_stats_up == 0` for 10m                                  |
| Messages stuck            | `wacrm_outbox_oldest_queued_age_seconds > 3600`                       |
| Failures piling up        | `increase(wacrm_outbox_terminal_failed[1h]) > 0`                      |
| Inbound not durable       | `wacrm_inbound_queue_stats_up == 0` for 10m                           |
| Inbound stuck             | `wacrm_inbound_queue_oldest_pending_age_seconds > 900`                |
| Inbound lost              | `wacrm_inbound_queue_dead > 0`                                        |
| Document copy failed      | `wacrm_customer_documents_failed > 0`                                 |
| Document copies stuck     | `wacrm_customer_documents_oldest_pending_age_seconds > 3600`          |
| Sign-in attack            | `increase(wacrm_edge_refusals_total{kind="signin_locked"}[15m]) > 10` |
| Untested integration live | `wacrm_integration_unverified == 1`                                   |
| Event loop stalls         | `nodejs_eventloop_lag_p99_seconds > 0.5` for 5m                       |

## Startup line

At start the server logs one line naming the optional integrations that
are switched on, and warns when any of them (RCS, SMS) runs on a wire
format nobody has tested against the real provider:

```
[posture] integrations on: typesafe, sms_sender; UNVERIFIED wire format in use: sms_sender (see docs/hr-workflows.md)
```

Unlike the package, the server does not refuse to start in that case:
each of those integrations is off until its variables are set on
purpose, and its docs say what to confirm first.

## Server log

In production every line the server writes starts with the time (UTC,
ISO 8601) and its level. Set `LOG_TIMESTAMPS=off` when the platform adds
its own (journald, Docker). A request that fails with an unhandled error
also writes one `[request-error]` line: method, path without the query
string, the route and Next's digest (the code a visitor sees on the error
page).
