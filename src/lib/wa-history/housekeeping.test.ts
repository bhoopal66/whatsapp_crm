import { describe, expect, it, vi } from 'vitest';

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
      errors: {},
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
