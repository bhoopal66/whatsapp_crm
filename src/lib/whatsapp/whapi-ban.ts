/**
 * Numbers that WhatsApp itself has blocked, as Whapi reports it.
 *
 * Whapi goes on trying to start the channel of a blocked number, so about
 * one look in five finds `LAUNCH`, `INIT` or no answer. Those say nothing:
 * its last clear word stands. In memory only: after a restart of the app the
 * next clear word is waited for.
 */

/** What Whapi's `/health` says about a channel. */
interface WhapiState {
  status: string;
  reason?: string | null;
}

/** Whapi's word for it (first seen 2026-12-22): `ERROR`, because `banned`. */
export function saysBanned({ status, reason }: WhapiState): boolean {
  return status === 'ERROR' && /\bbanned\b/i.test(reason ?? '');
}

// One per process, on globalThis: Next.js may bundle this module once per
// route, and what the five-minute check hears must reach every other route.
const GLOBAL_KEY = '__wacrmWhapiBanned';

function banned(): Set<string> {
  const g = globalThis as unknown as Record<string, Set<string> | undefined>;
  return (g[GLOBAL_KEY] ??= new Set());
}

/** The states that say how a number is doing, as `nextHealth` reads them. */
const CLEAR = ['AUTH', 'QR', 'ERROR'];

/** Take in what Whapi says about a number now. */
export function noteWhapiState(numberId: string, said: WhapiState): void {
  if (!CLEAR.includes(said.status)) return;
  if (saysBanned(said)) banned().add(numberId);
  else banned().delete(numberId);
}

/** Its token was saved, maybe another channel's: what was said is over. */
export function forgetBan(numberId: string): void {
  banned().delete(numberId);
}

export function isBanned(numberId: string): boolean {
  return banned().has(numberId);
}
