/**
 * Brain sync is off unless the server is told where the mirror writes
 * (BRAIN_BUNDLE_DIR) and which workspaces may use it (BRAIN_ACCOUNT_IDS).
 * Both are server environment, never client-settable: the bundle drives
 * the bot of a workspace, so the allowlist is an operator decision.
 */
import path from 'node:path';

type Env = Readonly<Record<string, string | undefined>>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The mirror directory: an absolute path, resolved, or null. */
export function brainSyncDir(env: Env = process.env): string | null {
  const raw = env.BRAIN_BUNDLE_DIR?.trim();
  if (!raw || raw.includes('\0') || !path.isAbsolute(raw)) return null;
  return path.resolve(raw);
}

/** Account ids allowed to use brain sync, lowercased; invalid ids dropped. */
export function brainSyncAllowedAccounts(
  env: Env = process.env
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const part of (env.BRAIN_ACCOUNT_IDS ?? '').split(/[\s,]+/)) {
    const id = part.toLowerCase();
    if (UUID_RE.test(id)) out.add(id);
  }
  return out;
}

export type BrainSyncAccess =
  | { enabled: true; dir: string }
  | { enabled: false; reason: 'not_configured' | 'not_allowed' };

export function brainSyncAccess(
  accountId: string,
  env: Env = process.env
): BrainSyncAccess {
  const dir = brainSyncDir(env);
  const allowed = brainSyncAllowedAccounts(env);
  if (dir === null || allowed.size === 0) {
    return { enabled: false, reason: 'not_configured' };
  }
  if (!allowed.has(accountId.toLowerCase())) {
    return { enabled: false, reason: 'not_allowed' };
  }
  return { enabled: true, dir };
}
