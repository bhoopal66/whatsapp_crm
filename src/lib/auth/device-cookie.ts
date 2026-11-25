// ============================================================
// A device that has signed in as a person before, so guessing at that
// person's password from elsewhere cannot keep them out.
//
// POST /api/auth/login limits password attempts per email whatever
// address they come from (password-check.ts). On its own that limit would
// let anyone lock a colleague out by guessing wrongly on purpose. A
// browser therefore keeps an httpOnly cookie from its last sign-ins, and
// a known device spends a budget of its own instead of the email's.
//
// The cookie proves nothing else: it holds no session, and the password,
// the (address, email) lock and the device's own budget still apply.
// ============================================================

import crypto from 'node:crypto';

export const DEVICE_COOKIE = 'wacrm-device';
const MAX_AGE_MS = 180 * 24 * 3600_000;
/** People sharing one computer: the newest this many are remembered. */
const MAX_ENTRIES = 5;

export const DEVICE_COOKIE_OPTIONS = {
  path: '/api/auth',
  httpOnly: true,
  sameSite: 'strict' as const,
  maxAge: MAX_AGE_MS / 1000,
};

function mac(email: string, at: number, nonce: string): string {
  const key = crypto
    .createHmac('sha256', Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'hex'))
    .update('device-cookie-v1')
    .digest();
  return crypto
    .createHmac('sha256', key)
    .update(`${email.toLowerCase()}\n${at}\n${nonce}`)
    .digest('base64url');
}

const entriesOf = (value: string | undefined | null): string[] =>
  (value ?? '').slice(0, 2000).split('~').filter(Boolean).slice(0, MAX_ENTRIES);

/** This device's own name for `email`, or null when it has not signed in as them. */
export function knownDevice(
  value: string | undefined | null,
  email: string,
  now = Date.now()
): string | null {
  for (const entry of entriesOf(value)) {
    const [at, nonce, sig, rest] = entry.split('.');
    if (!at || !nonce || !sig || rest !== undefined) continue;
    if (!/^\d{13}$/.test(at) || !/^[\w-]{22}$/.test(nonce)) continue;
    const age = now - Number(at);
    if (age < -60_000 || age > MAX_AGE_MS) continue;
    const a = Buffer.from(sig);
    const b = Buffer.from(mac(email, Number(at), nonce));
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return nonce;
  }
  return null;
}

/** The cookie after a sign-in as `email`: the newest entry first, one per person. */
export function rememberDevice(
  value: string | undefined | null,
  email: string,
  now = Date.now()
): string {
  const mine = knownDevice(value, email, now);
  const others = entriesOf(value).filter((e) => e.split('.')[1] !== mine);
  const nonce = mine ?? crypto.randomBytes(16).toString('base64url');
  return [`${now}.${nonce}.${mac(email, now, nonce)}`, ...others]
    .slice(0, MAX_ENTRIES)
    .join('~');
}
