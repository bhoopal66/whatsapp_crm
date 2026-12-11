/**
 * Process-wide "shutting down" flag (package 033c). Set once SIGTERM or
 * SIGINT arrives, so `/api/readyz` answers 503 and a load balancer stops
 * sending this instance new traffic while Next finishes in-flight
 * requests and pending `after()` work.
 *
 * `shutdownSignal()` is the same news for a background job. Next's exit
 * waits for `after()` work, and the site is down until it is done (or
 * systemd kills it after 90 s), so a job that can wait minutes for an
 * outside service gives up on it here.
 *
 * Kept on `globalThis` under `Symbol.for` keys, not in module-level
 * variables: `instrumentation.ts` and each route chunk may bundle their
 * own copy of this module, and the route must see the flag the
 * instrumentation hook set.
 *
 * Never calls `process.exit`: the standalone server owns exit (its own
 * SIGTERM/SIGINT handler closes the server and exits).
 */

const SHUTTING_DOWN = Symbol.for('wacrm.shuttingDown');
const HANDLERS_INSTALLED = Symbol.for('wacrm.shutdownHandlersInstalled');
const CONTROLLER = Symbol.for('wacrm.shutdownController');

type Flags = Record<symbol, boolean | undefined>;
const flags = () => globalThis as unknown as Flags;

function controller(): AbortController {
  const g = globalThis as unknown as Record<symbol, AbortController>;
  return (g[CONTROLLER] ??= new AbortController());
}

export function isShuttingDown(): boolean {
  return flags()[SHUTTING_DOWN] === true;
}

export function markShuttingDown(): void {
  flags()[SHUTTING_DOWN] = true;
  controller().abort();
}

/** Aborted once the process is told to stop. */
export function shutdownSignal(): AbortSignal {
  return controller().signal;
}

/** Tests only: put the process back to "serving". */
export function resetShutdownForTests(): void {
  delete flags()[SHUTTING_DOWN];
  delete flags()[HANDLERS_INSTALLED];
  delete flags()[CONTROLLER];
}

type SignalTarget = Pick<NodeJS.Process, 'once'>;

/**
 * Listen for SIGTERM and SIGINT once per process (a dev server re-runs
 * `register()` on every reload). Adds a listener beside Next's own, so
 * Next's exit handling is unchanged.
 */
export function installShutdownSignals(target: SignalTarget = process): void {
  const f = flags();
  if (f[HANDLERS_INSTALLED]) return;
  f[HANDLERS_INSTALLED] = true;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    target.once(signal, () => {
      markShuttingDown();
      console.info(`[shutdown] ${signal}: readiness now answers 503`);
    });
  }
}
