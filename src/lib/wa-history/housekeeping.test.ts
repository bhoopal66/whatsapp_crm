import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  runWaHistoryHousekeeping,
  WA_HISTORY_MEDIA_BUCKET,
  WA_HISTORY_STAGING_BUCKET,
  WA_HISTORY_SWEEP_LIMIT,
} from './housekeeping';

type RpcResult = { data: unknown; error: { message: string } | null };
type RemoveResult = {
  data: { name: string }[] | null;
  error: { message: string } | null;
};

function fakeAdmin(opts: {
  rpc?: Record<string, RpcResult>;
  remove?: (bucket: string, paths: string[]) => RemoveResult;
}) {
  const calls: string[] = [];
  const removed: Record<string, string[][]> = {};
  const rpc = vi.fn(async (name: string, args?: unknown) => {
    calls.push(name);
    if (name !== 'wa_history_import_fail_stale') {
      expect(args).toEqual({ p_limit: WA_HISTORY_SWEEP_LIMIT });
    }
    return opts.rpc?.[name] ?? { data: [], error: null };
  });
  const storage = {
    from: (bucket: string) => ({
      remove: vi.fn(async (paths: string[]) => {
        (removed[bucket] ??= []).push(paths);
        return (
          opts.remove?.(bucket, paths) ?? {
            data: paths.map((name) => ({ name })),
            error: null,
          }
        );
      }),
    }),
  };
  return { admin: { rpc, storage } as never, calls, removed };
}

/** Each test's own work directory: the real tmpdir is never swept. */
let workDir = '';
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'wa-hk-test-'));
  vi.stubEnv('WA_HISTORY_WORK_DIR', workDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(workDir, { recursive: true, force: true });
});

describe('runWaHistoryHousekeeping', () => {
  it('fails stale imports first, then removes their staging and orphaned media', async () => {
    const staged = [
      'account-a/staging/i1/backup',
      'account-a/staging/i1/key_file',
    ];
    const orphans = ['account-a/contact-c/x.jpg'];
    const { admin, calls, removed } = fakeAdmin({
      rpc: {
        wa_history_import_fail_stale: { data: 2, error: null },
        wa_history_stale_staging: { data: staged, error: null },
        wa_history_orphan_media: { data: orphans, error: null },
      },
    });
    const out = await runWaHistoryHousekeeping(admin);
    expect(calls).toEqual([
      'wa_history_import_fail_stale',
      'wa_history_stale_staging',
      'wa_history_orphan_media',
    ]);
    expect(removed[WA_HISTORY_STAGING_BUCKET]).toEqual([staged]);
    expect(removed[WA_HISTORY_MEDIA_BUCKET]).toEqual([orphans]);
    expect(out).toEqual({
      staleImports: 2,
      staging: { found: 2, deleted: 2, failed: [] },
      orphans: { found: 1, deleted: 1, failed: [] },
      tempDirs: { removed: 0, failed: 0 },
      errors: {},
    });
  });

  it("sweeps the extractor client's stale temp directories, as counts", async () => {
    const stale = join(workDir, 'wa-history-abc');
    mkdirSync(stale);
    const old = new Date(Date.now() - 7 * 60 * 60_000);
    utimesSync(stale, old, old);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const out = await runWaHistoryHousekeeping(fakeAdmin({}).admin);
    expect(out.tempDirs).toEqual({ removed: 1, failed: 0 });
    expect(existsSync(stale)).toBe(false);
    expect(JSON.stringify(info.mock.calls)).not.toContain(workDir);
    info.mockRestore();
  });

  it('survives a failed temp-directory sweep and records it', async () => {
    const { admin } = fakeAdmin({
      rpc: { wa_history_orphan_media: { data: ['m/1'], error: null } },
    });
    const thrown = await runWaHistoryHousekeeping(admin, {
      sweepTempDirs: async () => {
        throw new Error(`EACCES ${workDir}/wa-history-x`);
      },
    });
    expect(thrown.errors).toEqual({ tempDirs: 'temp dir sweep failed' });
    expect(thrown.orphans).toEqual({ found: 1, deleted: 1, failed: [] });
    const partial = await runWaHistoryHousekeeping(admin, {
      sweepTempDirs: async () => ({ removed: 2, failed: 1 }),
    });
    expect(partial.tempDirs).toEqual({ removed: 2, failed: 1 });
    expect(partial.errors).toEqual({
      tempDirs: '1 stale temp dir(s) not removed',
    });
  });

  it('never removes a staged upload from the media bucket or the reverse', async () => {
    const { admin, removed } = fakeAdmin({
      rpc: {
        wa_history_stale_staging: { data: ['s/1'], error: null },
        wa_history_orphan_media: { data: ['m/1'], error: null },
      },
    });
    await runWaHistoryHousekeeping(admin);
    expect(removed).toEqual({
      [WA_HISTORY_STAGING_BUCKET]: [['s/1']],
      [WA_HISTORY_MEDIA_BUCKET]: [['m/1']],
    });
  });

  it('removes in batches of 100 and skips non-string names', async () => {
    const many = Array.from({ length: 250 }, (_, i) => `m/${i}`);
    const { admin, removed } = fakeAdmin({
      rpc: {
        wa_history_orphan_media: { data: [...many, null, 7, ''], error: null },
      },
    });
    const out = await runWaHistoryHousekeeping(admin);
    expect(removed[WA_HISTORY_MEDIA_BUCKET]!.map((b) => b.length)).toEqual([
      100, 100, 50,
    ]);
    expect(out.orphans).toEqual({ found: 250, deleted: 250, failed: [] });
  });

  it('retries a failed remove once and reports what is left', async () => {
    let attempts = 0;
    const { admin } = fakeAdmin({
      rpc: {
        wa_history_stale_staging: { data: ['s/1', 's/2'], error: null },
        wa_history_orphan_media: { data: ['m/1'], error: null },
      },
      remove: (bucket, paths) => {
        if (bucket === WA_HISTORY_STAGING_BUCKET) {
          attempts++;
          return { data: null, error: { message: 'storage down' } };
        }
        return { data: paths.map((name) => ({ name })), error: null };
      },
    });
    const out = await runWaHistoryHousekeeping(admin);
    expect(attempts).toBe(2);
    expect(out.staging).toEqual({
      found: 2,
      deleted: 0,
      failed: ['s/1', 's/2'],
    });
    // The media sweep still ran.
    expect(out.orphans).toEqual({ found: 1, deleted: 1, failed: [] });
  });

  it('keeps going past a failed step and records each error', async () => {
    const { admin, removed } = fakeAdmin({
      rpc: {
        wa_history_import_fail_stale: {
          data: null,
          error: { message: 'timeout' },
        },
        wa_history_stale_staging: {
          data: null,
          error: { message: 'permission denied' },
        },
        wa_history_orphan_media: { data: ['m/1'], error: null },
      },
    });
    const out = await runWaHistoryHousekeeping(admin);
    expect(out.errors).toEqual({
      staleImports: 'timeout',
      staging: 'wa_history_stale_staging failed: permission denied',
    });
    expect(out.staging).toBeUndefined();
    expect(removed[WA_HISTORY_MEDIA_BUCKET]).toEqual([['m/1']]);
  });

  it('removes nothing when nothing is listed', async () => {
    const { admin, removed } = fakeAdmin({});
    const out = await runWaHistoryHousekeeping(admin);
    expect(removed).toEqual({});
    expect(out.staging).toEqual({ found: 0, deleted: 0, failed: [] });
    expect(out.orphans).toEqual({ found: 0, deleted: 0, failed: [] });
  });
});
