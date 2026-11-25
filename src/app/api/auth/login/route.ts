// ============================================================
// POST /api/auth/login — { email, password } → 200 { ok: true }
//
// Password sign-in, moved off the browser so a lockout can sit in front
// of GoTrue (module 017a). In order:
//
//   1. The lock and the admin rate limits (`admitAdmin`) for the pair
//      (client IP, lower-cased email). A locked pair answers 423 and a
//      refused rate 429 without GoTrue ever seeing the password.
//      Then the attempts on this person from everywhere together
//      (password-check.ts), so a pool of addresses is stopped as well.
//   2. `signInWithPassword` on the SSR client, which writes the session
//      cookies onto this response.
//   3. The outcome through the lockout (`settleAdmin`): a failure counts
//      toward 5 per (IP, email) / 20 per IP in 10 minutes → 15-minute
//      lock; a success clears the pair.
//   4. On success, the person's saved interface language
//      (`profiles.preferred_language`, migration 259) into the NEXT_LOCALE
//      cookie, so the first page renders in it on any device; no saved
//      language clears a cookie a previous login on this browser left.
//
// Every credential failure is one 401 with one message, so the answer
// never says whether the email exists or belonged to somebody who has
// left: GoTrue refuses a banned login before it reads the password, so a
// message of its own told anyone who used to work here. The lockout
// fails CLOSED: if its store cannot be read or written, sign-in answers
// 503 rather than let guesses through uncounted. GoTrue being down or
// throttling us is neither a failure nor a success, and is not counted.
//
// Without EDGE_CLIENT_IP_HEADER there is no client IP; the "IP" is then
// `unknown:<email>`, so one attacker cannot lock everyone out of a
// shared unknown bucket. The cost: the 20-per-IP limit becomes per
// email. Set the header (docs/security.md).
// ============================================================

import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { authErrorResponse as json } from '@/lib/auth/auth-error-response';
import {
  checkPassword,
  classifySignInError,
  isJsonRequest,
  MAX_PASSWORD_LENGTH,
  type SignInOutcome,
} from '@/lib/auth/password-check';
import { isLocale, LOCALE_COOKIE, LOCALE_COOKIE_OPTIONS } from '@/i18n/locales';
import { pickActiveProfile } from '@/lib/auth/active-profile';
import {
  DEVICE_COOKIE,
  DEVICE_COOKIE_OPTIONS,
  knownDevice,
  rememberDevice,
} from '@/lib/auth/device-cookie';
import { createClient } from '@/lib/supabase/server';
import { authCookieOptions } from '@/lib/supabase/urls';

const MESSAGES = {
  badRequest: 'Email and password are required',
  invalid: 'Invalid email or password',
  locked: 'Too many failed sign-in attempts. Try again later.',
  throttled: 'Too many sign-in requests. Try again shortly.',
  unavailable: 'Sign-in is temporarily unavailable',
} as const;

export async function POST(request: Request) {
  const creds = await readCredentials(request);
  if (!creds) return json(400, MESSAGES.badRequest);
  const { email, password } = creds;

  let signedIn: { supabase: SupabaseClient; userId: string | null } | null =
    null;
  const store = await cookies();
  const check = await checkPassword({
    headers: request.headers,
    email,
    device: knownDevice(store.get(DEVICE_COOKIE)?.value, email),
    label: 'POST /api/auth/login',
    attempt: async (user) => {
      const result = await signIn(user, password);
      if (result.supabase) {
        signedIn = { supabase: result.supabase, userId: result.userId };
      }
      return result.outcome;
    },
  });
  switch (check.outcome) {
    case 'locked':
      return json(423, MESSAGES.locked, check.retryAfterMs);
    case 'rate_limited':
      return json(429, MESSAGES.throttled, check.retryAfterMs);
    case 'throttled':
      return json(429, MESSAGES.throttled, 1000);
    case 'unavailable':
      return json(503, MESSAGES.unavailable);
    case 'banned':
    case 'invalid':
      return json(401, MESSAGES.invalid);
  }
  // Read through a call: TypeScript does not see the closure's write.
  const { supabase, userId } = (() => signedIn)() ?? {
    supabase: null,
    userId: null,
  };
  try {
    store.set(
      DEVICE_COOKIE,
      rememberDevice(store.get(DEVICE_COOKIE)?.value, email),
      {
        ...DEVICE_COOKIE_OPTIONS,
        secure: authCookieOptions().secure,
      }
    );
  } catch (err) {
    console.error('[POST /api/auth/login] device cookie failed:', err);
  }
  if (supabase && userId) await applySavedLanguage(supabase, userId);
  return NextResponse.json({ ok: true });
}

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

/**
 * Step 4. Best-effort: a failed read (or a database before 259, where
 * the column is missing) leaves the cookie as it is and never fails the
 * sign-in. The browser-side sync in use-auth repairs it on the next load.
 */
async function applySavedLanguage(
  supabase: SupabaseClient,
  userId: string
): Promise<void> {
  try {
    // `*`, not the column: before 259 it is missing, and naming it
    // would fail the read. Colleagues' rows are visible too: own only.
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('user_id', userId);
    if (error) return;
    const row = pickActiveProfile(
      (data ?? []) as {
        is_active?: boolean | null;
        preferred_language?: unknown;
      }[]
    );
    if (!row || !('preferred_language' in row)) return;
    const store = await cookies();
    if (isLocale(row.preferred_language)) {
      store.set(LOCALE_COOKIE, row.preferred_language, LOCALE_COOKIE_OPTIONS);
    } else {
      store.delete(LOCALE_COOKIE);
    }
  } catch (err) {
    console.error('[POST /api/auth/login] reading the language failed:', err);
  }
}

async function readCredentials(
  request: Request
): Promise<{ email: string; password: string } | null> {
  // JSON only: a cross-site form cannot send it without a preflight,
  // which keeps another site from signing a visitor in (login CSRF).
  if (!isJsonRequest(request)) return null;
  const body = (await request.json().catch(() => null)) as {
    email?: unknown;
    password?: unknown;
  } | null;
  const email = typeof body?.email === 'string' ? body.email.trim() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (
    !email ||
    email.length > 320 ||
    !password ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    return null;
  }
  return { email, password };
}

async function signIn(
  email: string,
  password: string
): Promise<{
  outcome: SignInOutcome;
  supabase: SupabaseClient | null;
  userId: string | null;
}> {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    return {
      outcome: error ? classifySignInError(error) : 'ok',
      supabase,
      userId: data?.user?.id ?? null,
    };
  } catch (err) {
    console.error('[POST /api/auth/login] sign-in failed:', err);
    return { outcome: 'unavailable', supabase: null, userId: null };
  }
}
