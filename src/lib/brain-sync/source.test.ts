import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { catalogueBankCodes, sha256Hex } from './bundle';
import { readBrainBundle } from './source';
import { BUNDLE_FORMAT, BUNDLE_LIMITS, MIRROR_FILES } from './types';

const opts = { bankCodes: catalogueBankCodes() };
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'brain-sync-source-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function publish(
  bytes: Uint8Array | string,
  sidecar: string | null = `${sha256Hex(bytes)}  crm-bundle.json\n`
): Promise<void> {
  await writeFile(path.join(dir, MIRROR_FILES.bundle), bytes);
  if (sidecar !== null) {
    await writeFile(path.join(dir, MIRROR_FILES.sidecar), sidecar);
  }
}

const SECRET = 'SECRET-PAYLOAD-TEXT';

describe('readBrainBundle', () => {
  it('reports missing when nothing is published', async () => {
    const r = await readBrainBundle(dir, opts);
    expect(r).toEqual({
      kind: 'missing',
      detail: 'No bundle has been published yet',
      mirror: null,
    });
  });

  it('reports missing when the directory does not exist', async () => {
    const r = await readBrainBundle(path.join(dir, 'nope'), opts);
    expect(r.kind).toBe('missing');
  });

  it('refuses a bundle over the size limit', async () => {
    const file = path.join(dir, MIRROR_FILES.bundle);
    await writeFile(file, '');
    await truncate(file, BUNDLE_LIMITS.fileBytes + 1);
    const r = await readBrainBundle(dir, opts);
    expect(r.kind).toBe('corrupt');
    if (r.kind === 'corrupt') expect(r.detail).toMatch(/larger than/);
  });

  it('refuses a bundle without a sidecar', async () => {
    await publish(JSON.stringify({ format: BUNDLE_FORMAT, version: 1 }), null);
    const r = await readBrainBundle(dir, opts);
    expect(r.kind).toBe('corrupt');
    if (r.kind === 'corrupt')
      expect(r.detail).toMatch(/bundle\.sha256 is missing/);
  });

  it('refuses an unparsable sidecar', async () => {
    await publish('{}', 'not a checksum\n');
    const r = await readBrainBundle(dir, opts);
    expect(r.kind).toBe('corrupt');
    if (r.kind === 'corrupt') expect(r.detail).toMatch(/SHA-256/);
  });

  it('refuses a checksum mismatch that persists after one retry', async () => {
    await publish('{}', `${sha256Hex('something else')}  crm-bundle.json\n`);
    const r = await readBrainBundle(dir, opts, 5);
    expect(r.kind).toBe('corrupt');
    if (r.kind === 'corrupt') expect(r.detail).toMatch(/checksum mismatch/);
  });

  it('refuses invalid UTF-8', async () => {
    await publish(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]));
    const r = await readBrainBundle(dir, opts);
    expect(r.kind).toBe('corrupt');
    if (r.kind === 'corrupt') expect(r.detail).toMatch(/UTF-8/);
  });

  it('refuses invalid JSON without quoting it', async () => {
    await publish(`{"format": ${SECRET}}`);
    const r = await readBrainBundle(dir, opts);
    expect(r.kind).toBe('corrupt');
    if (r.kind === 'corrupt') {
      expect(r.detail).toMatch(/not valid JSON/);
      expect(r.detail).not.toContain(SECRET);
    }
  });

  it('reports an invalid bundle with its hash and issues', async () => {
    const bytes = JSON.stringify({ format: BUNDLE_FORMAT, version: 2 });
    await publish(bytes);
    const r = await readBrainBundle(dir, opts);
    expect(r).toMatchObject({
      kind: 'invalid',
      hash: sha256Hex(bytes),
      issues: [{ path: 'version' }],
    });
  });

  it('reads again when the checksum lands just after the bundle', async () => {
    // The mirror renames the bundle into place, then its checksum file.
    const bytes = JSON.stringify({ format: BUNDLE_FORMAT, version: 1 });
    await publish(
      bytes,
      `${sha256Hex('the previous bundle')}  crm-bundle.json\n`
    );
    const fix = new Promise<void>((resolve) =>
      setTimeout(() => {
        void writeFile(
          path.join(dir, MIRROR_FILES.sidecar),
          `${sha256Hex(bytes)}  crm-bundle.json\n`
        ).then(() => resolve());
      }, 20)
    );
    const r = await readBrainBundle(dir, opts, 200);
    await fix;
    expect(r.kind).toBe('ok');
  });

  it('returns a valid bundle with its hash', async () => {
    const bytes = JSON.stringify({
      format: BUNDLE_FORMAT,
      version: 1,
      partner_banks: [' WIO '],
    });
    await publish(bytes);
    const r = await readBrainBundle(dir, opts);
    expect(r).toEqual({
      kind: 'ok',
      hash: sha256Hex(bytes),
      bundle: { format: BUNDLE_FORMAT, version: 1, partner_banks: ['WIO'] },
      mirror: null,
    });
  });
});

describe('readBrainBundle: state.json', () => {
  beforeEach(async () => {
    await publish(JSON.stringify({ format: BUNDLE_FORMAT, version: 1 }));
  });

  async function stateAfter(content: string | Uint8Array) {
    await writeFile(path.join(dir, MIRROR_FILES.state), content);
    return (await readBrainBundle(dir, opts)).mirror;
  }

  it('reads the mirror state, tolerating wrong types and extra keys', async () => {
    const mirror = await stateAfter(
      JSON.stringify({
        repo: 'org/brain',
        branch: 'main',
        commit: 42,
        committed_at: '2026-12-01T10:00:00Z',
        ok: 'yes',
        extra: true,
      })
    );
    expect(mirror).toEqual({
      repo: 'org/brain',
      branch: 'main',
      commit: null,
      committed_at: '2026-12-01T10:00:00Z',
      fetched_at: null,
      ok: false,
      error: null,
    });
  });

  it('reads ok: true and an error text', async () => {
    const mirror = await stateAfter(
      JSON.stringify({ ok: true, error: 'late' })
    );
    expect(mirror).toMatchObject({ ok: true, error: 'late' });
  });

  it('gives a null mirror for bad JSON, a non-object, bad UTF-8 or oversize', async () => {
    expect(await stateAfter('{nope')).toBeNull();
    expect(await stateAfter('[1]')).toBeNull();
    expect(await stateAfter(new Uint8Array([0xff]))).toBeNull();
    expect(
      await stateAfter(
        JSON.stringify({ repo: 'x'.repeat(BUNDLE_LIMITS.stateBytes) })
      )
    ).toBeNull();
  });

  it('keeps the mirror state alongside a missing bundle', async () => {
    await rm(path.join(dir, MIRROR_FILES.bundle));
    const r = await readBrainBundle(dir, opts);
    expect(r.kind).toBe('missing');
    expect(r.mirror).toBeNull();
    await writeFile(path.join(dir, MIRROR_FILES.state), '{"ok":true}');
    const r2 = await readBrainBundle(dir, opts);
    expect(r2.kind).toBe('missing');
    expect(r2.mirror?.ok).toBe(true);
  });
});
