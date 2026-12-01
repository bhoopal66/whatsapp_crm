/**
 * Brain sync: read what the server mirror published into
 * BRAIN_BUNDLE_DIR. Server only (node:fs).
 *
 * Never throws for a file problem: every outcome is a
 * BundleSourceResult. A `detail` never quotes file content (not even a
 * JSON parser's message, which can echo the bytes it choked on), since
 * it is shown to admins and may be logged.
 */
import { open } from 'node:fs/promises';
import path from 'node:path';

import { parseSidecar, sha256Hex, validateBundle } from './bundle';
import {
  BUNDLE_LIMITS,
  MIRROR_FILES,
  type BundleSourceResult,
  type MirrorState,
} from './types';

/** Far above `<64 hex>  crm-bundle.json\n`; anything bigger is not a sidecar. */
const SIDECAR_MAX_BYTES = 4_096;

type CappedRead =
  | { kind: 'ok'; bytes: Uint8Array }
  | { kind: 'missing' }
  | { kind: 'too_big' }
  | { kind: 'error'; code: string };

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown error';
}

/**
 * Read a whole file through one handle, refusing more than `max` bytes.
 * The size is checked on the handle (not the path), and the read stops
 * at max + 1 bytes, so a file that grows after the stat is still refused.
 */
async function readCapped(file: string, max: number): Promise<CappedRead> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (err) {
    const code = errorCode(err);
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { kind: 'missing' }
      : { kind: 'error', code };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return { kind: 'error', code: 'not a regular file' };
    if (st.size > max) return { kind: 'too_big' };
    const buf = Buffer.alloc(max + 1);
    let filled = 0;
    while (filled < buf.length) {
      const { bytesRead } = await handle.read(
        buf,
        filled,
        buf.length - filled,
        filled
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled > max) return { kind: 'too_big' };
    return { kind: 'ok', bytes: buf.subarray(0, filled) };
  } catch (err) {
    return { kind: 'error', code: errorCode(err) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** state.json, read tolerantly: any problem means "no mirror state". */
async function readMirrorState(dir: string): Promise<MirrorState | null> {
  const read = await readCapped(
    path.join(dir, MIRROR_FILES.state),
    BUNDLE_LIMITS.stateBytes
  );
  if (read.kind !== 'ok') return null;
  const text = decodeUtf8(read.bytes);
  if (text === null) return null;
  const parsed = parseJson(text);
  if (!parsed.ok) return null;
  const v = parsed.value;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const s = (x: unknown): string | null => (typeof x === 'string' ? x : null);
  return {
    repo: s(o.repo),
    branch: s(o.branch),
    commit: s(o.commit),
    committed_at: s(o.committed_at),
    fetched_at: s(o.fetched_at),
    ok: o.ok === true,
    error: s(o.error),
  };
}

const MISMATCH_DETAIL = `${MIRROR_FILES.bundle} does not match ${MIRROR_FILES.sidecar} (checksum mismatch); the mirror may be mid-update, try again shortly`;

/**
 * Reads, verifies and validates the bundle the mirror published in `dir`.
 * The mirror renames the bundle into place before its checksum file
 * (wacrm-tools/brain-mirror/mirror.sh), so a read between the two
 * renames sees a mismatch: wait `retryDelayMs` and read once more before
 * calling it corrupt.
 */
export async function readBrainBundle(
  dir: string,
  opts: { bankCodes: ReadonlySet<string> },
  retryDelayMs = 250
): Promise<BundleSourceResult> {
  const first = await readBrainBundleOnce(dir, opts);
  if (first.kind !== 'corrupt' || first.detail !== MISMATCH_DETAIL) {
    return first;
  }
  await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  return readBrainBundleOnce(dir, opts);
}

async function readBrainBundleOnce(
  dir: string,
  opts: { bankCodes: ReadonlySet<string> }
): Promise<BundleSourceResult> {
  const [mirror, bundleRead] = await Promise.all([
    readMirrorState(dir),
    readCapped(path.join(dir, MIRROR_FILES.bundle), BUNDLE_LIMITS.fileBytes),
  ]);
  const bundleName = MIRROR_FILES.bundle;
  const sidecarName = MIRROR_FILES.sidecar;
  const corrupt = (detail: string): BundleSourceResult => ({
    kind: 'corrupt',
    detail,
    mirror,
  });

  switch (bundleRead.kind) {
    case 'missing':
      return {
        kind: 'missing',
        detail: 'No bundle has been published yet',
        mirror,
      };
    case 'too_big':
      return corrupt(
        `${bundleName} is larger than the ${BUNDLE_LIMITS.fileBytes.toLocaleString('en-US')}-byte limit`
      );
    case 'error':
      return corrupt(`${bundleName} could not be read (${bundleRead.code})`);
    case 'ok':
      break;
  }
  const bytes = bundleRead.bytes;

  const sidecarRead = await readCapped(
    path.join(dir, sidecarName),
    SIDECAR_MAX_BYTES
  );
  if (sidecarRead.kind === 'missing') {
    return corrupt(
      `${sidecarName} is missing, so the bundle cannot be verified`
    );
  }
  if (sidecarRead.kind === 'error') {
    return corrupt(`${sidecarName} could not be read (${sidecarRead.code})`);
  }
  const sidecarText =
    sidecarRead.kind === 'ok' ? decodeUtf8(sidecarRead.bytes) : null;
  const expected = sidecarText === null ? null : parseSidecar(sidecarText);
  if (expected === null) {
    return corrupt(`${sidecarName} does not hold a SHA-256 checksum`);
  }

  const hash = sha256Hex(bytes);
  if (hash !== expected) {
    return corrupt(MISMATCH_DETAIL);
  }

  const text = decodeUtf8(bytes);
  if (text === null) return corrupt(`${bundleName} is not valid UTF-8`);
  const parsed = parseJson(text);
  if (!parsed.ok) return corrupt(`${bundleName} is not valid JSON`);

  const result = validateBundle(parsed.value, opts);
  if (!result.ok) {
    return { kind: 'invalid', hash, issues: result.issues, mirror };
  }
  return { kind: 'ok', hash, bundle: result.bundle, mirror };
}
