import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The worker runs on plain Node, with type stripping and its own import
// hook instead of the bundler. Vitest would hide a src file that cannot
// be loaded that way (a parameter property, an npm import, a new kind of
// specifier), so this starts the real script.
const ROOT = resolve(import.meta.dirname, '../../..');

function start(nodeArgs: string[]) {
  return new Promise<{ code: unknown; stderr: string }>((done) => {
    execFile(
      process.execPath,
      [...nodeArgs, resolve(ROOT, 'scripts/customer-docs-worker.mjs')],
      { env: {} as NodeJS.ProcessEnv, timeout: 30_000 },
      (err, _stdout, stderr) => done({ code: err?.code ?? 0, stderr })
    );
  });
}

describe('scripts/customer-docs-worker.mjs', () => {
  it('loads on plain Node and refuses an empty configuration', async () => {
    const { code, stderr } = await start([]);
    expect(stderr).toContain('missing configuration');
    expect(code).toBe(2);
  }, 40_000);

  it('reads only what docs/customer-documents.md lists, so not node_modules', async () => {
    const allowed = [
      'package.json',
      'scripts/customer-docs-worker.mjs',
      'src/lib/customer-docs/doc-detect.ts',
      'src/lib/customer-docs/doc-text.ts',
      'src/lib/customer-docs/nas-worker.ts',
      'src/lib/media/capped-body.ts',
      'src/lib/media/own-object.ts',
      'src/lib/webhooks/safe-fetch.ts',
      'src/lib/webhooks/ssrf.ts',
    ];
    const { code, stderr } = await start([
      '--permission',
      ...allowed.map((f) => `--allow-fs-read=${resolve(ROOT, f)}`),
    ]);
    expect(stderr).toContain('missing configuration');
    expect(code).toBe(2);
  }, 40_000);
});
