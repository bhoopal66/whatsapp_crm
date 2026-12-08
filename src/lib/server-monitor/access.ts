/**
 * Who may see the server monitor, and where its snapshot file is.
 *
 * The page shows the machine, not a workspace: its CPU, memory and disks,
 * and every service on it. One server can hold several workspaces, and an
 * admin of one of them is not the person who runs the server. So a role is
 * not enough: the server's operator names the workspaces that may see it,
 * in the server's environment (SERVER_MONITOR_ACCOUNT_IDS), which no
 * screen and no database row can change. Unset means off, for everyone.
 */
import path from 'node:path';

type Env = Readonly<Record<string, string | undefined>>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where the collector writes when nothing else is configured. */
export const DEFAULT_SNAPSHOT_FILE = '/run/wacrm-monitor/snapshot.json';

/** Workspace ids allowed to see the monitor, lowercased; invalid ids dropped. */
export function serverMonitorAllowedAccounts(
  env: Env = process.env
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const part of (env.SERVER_MONITOR_ACCOUNT_IDS ?? '').split(/[\s,]+/)) {
    const id = part.toLowerCase();
    if (UUID_RE.test(id)) out.add(id);
  }
  return out;
}

/** Whether `accountId` is one of the workspaces the operator named. */
export function serverMonitorAllowed(
  accountId: string,
  env: Env = process.env
): boolean {
  return serverMonitorAllowedAccounts(env).has(accountId.toLowerCase());
}

/**
 * The snapshot file: SERVER_MONITOR_FILE, else the default. A value that
 * is not an absolute path answers null (no snapshot) rather than falling
 * back: a typo must not make the app read some other file.
 */
export function serverMonitorFile(env: Env = process.env): string | null {
  const raw = env.SERVER_MONITOR_FILE?.trim();
  if (!raw) return DEFAULT_SNAPSHOT_FILE;
  if (raw.includes('\0') || !path.isAbsolute(raw)) return null;
  return path.resolve(raw);
}
