> Read this file before changing this area.

### Server monitor (`lib/server-monitor/*`, `scripts/server-monitor.mjs`)

Settings → System → Server monitor: the host's CPU, memory, disks and
services, and the memory of each OpenWA number's browser. Read only.
`docs/server-monitor.md` is the contract. No migration, no table.

- **Two processes, one file.** The collector
  (`scripts/server-monitor.mjs` → `collector.ts`, `proc.ts`; its own root
  service, `scripts/systemd/wacrm-server-monitor.service`) samples the host
  and writes one JSON file. The app only reads that file
  (`read-snapshot.ts`). **The app never reads /proc, runs a command or
  reaches Docker**, and the collector never starts a process, opens a
  socket or writes anything else: do not move work across that line.
- **`snapshot.ts` is the trust boundary**, loaded by both sides.
  `parseSnapshot` rebuilds the snapshot from the fields it names (ranges,
  `NAME_RE`, list caps) and refuses the whole file otherwise; a field it
  does not name never reaches the API. A new figure is added there first,
  with a refusal test, then in the collector, `view.ts` and the screen.
  Numbers and short names only: never a command line, a path or an address.
  The collector loads it with Node's type stripping: erasable syntax only,
  `import type` for types, no npm package.
- **Two gates** in `GET /api/server-monitor`, role first:
  `requireRole('admin')`, then `serverMonitorAllowed(accountId)`
  (`access.ts`, `SERVER_MONITOR_ACCOUNT_IDS`). The page shows the machine,
  so a role is not enough (one server holds several workspaces); unset
  means off for everyone. An admin of any other workspace gets the same 404
  `not_available`, and neither the file nor the database is touched for
  them. 503 `no_snapshot` when allowed but nothing usable was written.
- **No gateway id leaves `buildView`** (`view.ts`). A browser is matched
  to the workspace's own OpenWA rows (`whatsapp_config.phone_number_id` is
  the gateway session id, 144), read under the caller's RLS with
  `NUMBER_COLUMNS` (never a token column); the answer carries our row id.
  A browser that matches no row is only counted in `others`.
- The file is read as untrusted input: no link followed, no blocking
  open, a regular file of at most `SNAPSHOT_MAX_BYTES`; a refusal is
  logged once per reason, never with content. The collector logs error
  codes only, never a command line or a session id.
- A volume's `statfs` can hang for ever on a network mount: at most one
  pending call per volume, 3 s, then `unavailable`. A deadline only stops
  the waiting; the thread stays blocked. So stuck calls are counted, in
  two budgets that never borrow from each other (`stuckCap`: half of
  libuv's pool, which the unit sets to 24; `stuckBudgets`: 6 for volumes,
  6 for `/proc/<pid>` reads): stuck process reads must never blank a
  healthy disk, nor a dead share hold the numbers back. Volumes are asked
  one after another and a `/proc/<pid>` read gets 500 ms. Past 5
  intervals (at least 2 minutes) without a finished tick the collector
  SIGKILLs itself (`watchdogExpired`); never `process.exit`, which joins
  the stuck thread. Per-number memory is PSS from `smaps_rollup` (about
  3 ms a process), so that pass runs about once a minute, not every tick.
  A run by hand (`--once`) needs `UV_THREADPOOL_SIZE=24` too.
- **A sum that is short is never published as complete, and old figures
  are never published as fresh for long.** A number with a process that
  was not read keeps its previous figures for two passes
  (`CARRY_MAX_PASSES`), then is left out until it is measured whole; the
  gateway's own memory likewise, then the pass is held (`HELD`: the
  previous sample stands with its old `at`). The screen says so once the
  numbers are more than three rounds behind the snapshot
  (`numbersBehindMs`, `measuredBehind`). Known limit, stated in pass 1: a
  process whose `cmdline` was never read (the first pass after a start)
  cannot be told from any other stuck process. `gateway: null` means "no
  browser found": a pass held before the first sample reads as that.
- The collector deletes nothing but its own leftover temp files
  (`<file>.<pid>.tmp`), once at start, and never one whose pid is running.
- **The unit file is the sandbox**, and each line was tried on a server
  under a test name: try a changed unit the same way before shipping it.
  One capability, `CAP_SYS_PTRACE` (PSS of another user's process). It is
  root-equivalent in principle (`/proc/<pid>/mem`), acceptable only while
  the collector takes no outside input, has no network and writes one
  file: never add a socket, a spawn or a config that names a file to
  read. `ProtectHome=tmpfs` with `BindReadOnlyPaths` for `scripts/`,
  `src/lib/server-monitor/` and `package.json`: an import from anywhere
  else stops the service from starting.
- The screen (`components/settings/server-monitor-panel.tsx`,
  `server-monitor/*`, helpers in `format.ts`) renders every name from the
  answer as text, polls every 15 s while visible, and stops after
  `not_available`.
