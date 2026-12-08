/**
 * Reads the collector's snapshot file for the server monitor. Server-only
 * (node:fs).
 *
 * The file is written by another program, so it is read as untrusted
 * input: opened without following a link and without blocking (a pipe put
 * in its place would hang the request), accepted only as a regular file of
 * a bounded size, and handed to `parseSnapshot`, which rebuilds it from
 * the fields it knows. Any failure answers null and is told apart only in
 * the log, once per reason, never with the file's content.
 */
import { constants, promises as fs } from 'node:fs';

import {
  SNAPSHOT_MAX_BYTES,
  parseSnapshot,
  type MonitorSnapshot,
} from './snapshot';

type Refusal =
  'unreadable' | 'not_a_file' | 'too_large' | 'not_json' | 'invalid';

/** Reasons already logged by this process: a poll every 15 s must not fill the log. */
const warned = new Set<Refusal>();

function refuse(reason: Refusal, code?: string): null {
  if (!warned.has(reason)) {
    warned.add(reason);
    console.warn(
      `[server-monitor] the snapshot file was refused: ${reason}${code ? ` (${code})` : ''}`
    );
  }
  return null;
}

/** Test-only: forget which reasons were logged. */
export function __resetSnapshotWarningsForTests(): void {
  warned.clear();
}

/**
 * The snapshot in `file`, or null: no file (the collector is not
 * installed: said nowhere, it is the usual state of a server without it),
 * or a file this module refuses.
 */
export async function readSnapshot(
  file: string | null
): Promise<MonitorSnapshot | null> {
  if (file === null) return null;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      file,
      // O_NOCTTY: a terminal device put in the file's place must never
      // become the server's controlling terminal.
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        constants.O_NOCTTY
    );
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    return refuse('unreadable', typeof code === 'string' ? code : undefined);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return refuse('not_a_file');
    if (stat.size > SNAPSHOT_MAX_BYTES) return refuse('too_large');
    // One byte more than allowed: a file that grew after the stat is
    // still refused rather than read without a bound.
    const buffer = Buffer.alloc(SNAPSHOT_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > SNAPSHOT_MAX_BYTES) return refuse('too_large');
    let raw: unknown;
    try {
      raw = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    } catch {
      return refuse('not_json');
    }
    return parseSnapshot(raw) ?? refuse('invalid');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    return refuse('unreadable', typeof code === 'string' ? code : undefined);
  } finally {
    await handle.close().catch(() => {});
  }
}
