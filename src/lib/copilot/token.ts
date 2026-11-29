/**
 * The short-lived token the app signs for the Copilot (HS256), and the
 * seal that binds a Copilot session to the person who started it.
 * Server-only (node:crypto); the token and the secret never reach a
 * browser: the app's proxy routes call the agent themselves.
 *
 * Claims (checked by copilot/agent/channels/eve.ts):
 *   iss  this app's origin       aud  "taamul-copilot"
 *   sub  "<workspace>:<user>"    role "owner" | "admin"
 *   iat, exp (10 minutes), jti
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const COPILOT_AUDIENCE = 'taamul-copilot';
export const COPILOT_TOKEN_TTL_S = 600;

const b64url = (v: Buffer | string) => Buffer.from(v).toString('base64url');

export function signCopilotToken(args: {
  secret: string;
  issuer: string;
  workspaceId: string;
  userId: string;
  role: 'owner' | 'admin';
  now?: number;
  jti?: string;
}): string {
  const iat = Math.floor((args.now ?? Date.now()) / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      iss: args.issuer,
      aud: COPILOT_AUDIENCE,
      sub: `${args.workspaceId}:${args.userId}`,
      role: args.role,
      iat,
      exp: iat + COPILOT_TOKEN_TTL_S,
      jti: args.jti ?? randomUUID(),
    })
  );
  const sig = createHmac('sha256', args.secret)
    .update(`${header}.${payload}`)
    .digest();
  return `${header}.${payload}.${b64url(sig)}`;
}

/** Eve session ids are opaque run ids such as "wrun_01AR…". */
export const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * A session handle the browser holds: "<sessionId>.<mac>", the mac over
 * workspace, user and session. Eve does not check who uses a session, so
 * the proxy refuses any handle not sealed for the caller.
 */
export function sealSession(
  secret: string,
  who: { workspaceId: string; userId: string },
  sessionId: string
): string {
  const mac = createHmac('sha256', secret)
    .update(`copilot-session|${who.workspaceId}|${who.userId}|${sessionId}`)
    .digest('base64url');
  return `${sessionId}.${mac}`;
}

/** The session id if `handle` was sealed for this caller, else null. */
export function openSession(
  secret: string,
  who: { workspaceId: string; userId: string },
  handle: unknown
): string | null {
  if (typeof handle !== 'string') return null;
  const dot = handle.lastIndexOf('.');
  if (dot <= 0) return null;
  const sessionId = handle.slice(0, dot);
  if (!SESSION_ID.test(sessionId)) return null;
  const expected = Buffer.from(sealSession(secret, who, sessionId));
  const given = Buffer.from(handle);
  return expected.length === given.length && timingSafeEqual(expected, given)
    ? sessionId
    : null;
}
