// ============================================================
// Who asked for an OpenWA number's QR code, and when (this process only).
//
// "Scan again" (`startOpenWANumber`) writes here and the parking sweep
// (`parkIdleOpenWASessions`) reads it, so a browser somebody is about to
// scan is never put to sleep under them. It lives in its own module
// because `openwa-number.ts` imports `openwa-cleanup.ts`, so the sweep
// cannot import the other way.
//
// In memory, keyed by our `whatsapp_config` row id. After an app restart
// both maps are empty, which only ever makes the sweep wait longer (it
// keeps a number until it has seen it idle for the full window itself)
// and "Scan again" restart a code once more.
// ============================================================

/** Row id → when a person last pressed "Scan again" for it (ms). */
export const openwaScanWanted = new Map<string, number>();

/** Row id → when this process last asked the gateway to start it (ms). */
const openwaStarted = new Map<string, number>();

export function noteOpenWAScanWanted(rowId: string, at: number): void {
  openwaScanWanted.set(rowId, at);
}

export function noteOpenWAStarted(rowId: string, at: number): void {
  openwaStarted.set(rowId, at);
}

/**
 * Take back a start this process recorded and then did not make, so a
 * Retry starts again. Only while the record still holds `at`: a later
 * start recorded since is left in place.
 */
export function forgetOpenWAStarted(rowId: string, at: number): void {
  if (openwaStarted.get(rowId) === at) openwaStarted.delete(rowId);
}

export function openwaStartedAt(rowId: string): number | undefined {
  return openwaStarted.get(rowId);
}

/** Tests only: forget every request and start. */
export function resetOpenWAScanRecords(): void {
  openwaScanWanted.clear();
  openwaStarted.clear();
}
