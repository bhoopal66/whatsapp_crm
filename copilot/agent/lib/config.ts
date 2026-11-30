/**
 * Environment switches the agent reads, kept pure so they are tested
 * (`config.test.ts`) without the Eve runtime.
 */

const TRUE = new Set(['1', 'true', 'yes', 'on']);

/** Automatic conversation capture into Supermemory: off unless asked for. */
export function captureEnabled(
  env: Record<string, string | undefined>
): boolean {
  return TRUE.has((env.COPILOT_MEMORY_CAPTURE ?? '').trim().toLowerCase());
}

/** The CRM's base URL: https only, except a loopback host in development. */
export function taamulBaseUrl(env: Record<string, string | undefined>): string {
  const raw = (env.TAAMUL_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (!raw) throw new Error('TAAMUL_BASE_URL is required');
  const url = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw new Error('TAAMUL_BASE_URL must use https');
  return url.origin;
}

/**
 * The app-signed token's subject: "<workspace id>:<user id>", both
 * uuids. Null for anything else.
 */
export function parsePrincipal(
  principalId: unknown,
  issuer: string
): { workspaceId: string; userId: string } | null {
  // eve names a JWT principal "<iss>:<sub>"; the sub is ours.
  if (typeof principalId !== 'string') return null;
  const prefix = `${issuer}:`;
  if (!principalId.startsWith(prefix)) return null;
  const m =
    /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      principalId.slice(prefix.length)
    );
  return m
    ? { workspaceId: m[1]!.toLowerCase(), userId: m[2]!.toLowerCase() }
    : null;
}

/** The roles the app mints a Copilot token for: they already see the whole workspace. */
export const COPILOT_ROLES = ['owner', 'admin'] as const;
