import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { __resetSnapshotWarningsForTests, readSnapshot } from './read-snapshot';
import { SNAPSHOT_MAX_BYTES } from './snapshot';

const SNAPSHOT = {
  v: 1,
  at: 1_796_720_000_000,
  intervalMs: 15_000,
  host: {
    uptimeS: 10,
    cores: 2,
    load: [0.1, 0.2, 0.3],
    cpuPct: 3,
    memTotal: 1000,
    memAvailable: 500,
    swapTotal: 0,
    swapFree: 0,
  },
  volumes: [],
  services: [],
  gateway: null,
  history: [],
};

let dir: string;
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'server-monitor-read-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  warn.mockRestore();
});
beforeEach(() => {
  __resetSnapshotWarningsForTests();
  warn.mockClear();
});

async function file(name: string, content: string | Buffer): Promise<string> {
  const full = path.join(dir, name);
  await writeFile(full, content);
  return full;
}

describe('readSnapshot', () => {
  it('refuses a pipe in the file’s place at once, with nobody writing to it', async () => {
    const fifo = path.join(dir, 'pipe.json');
    execFileSync('mkfifo', [fifo]);
    try {
      const started = Date.now();
      expect(await readSnapshot(fifo)).toBeNull();
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      // A reader blocked on the pipe must never outlive the test.
      try {
        closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
      await rm(fifo, { force: true });
    }
  }, 5000);

  it('reads a snapshot the collector wrote', async () => {
    const full = await file('ok.json', JSON.stringify(SNAPSHOT));
    expect(await readSnapshot(full)).toEqual(SNAPSHOT);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers nothing, and says nothing, when there is no file', async () => {
    expect(await readSnapshot(path.join(dir, 'missing.json'))).toBeNull();
    expect(await readSnapshot(path.join(dir, 'ok.json', 'x'))).toBeNull();
    expect(await readSnapshot(null)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses a file over the size cap without parsing it', async () => {
    const big = Buffer.alloc(SNAPSHOT_MAX_BYTES + 1, 0x20);
    const full = await file('big.json', big);
    expect(await readSnapshot(full)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('too_large'));
  });

  it('refuses a link, even one that points at a good snapshot', async () => {
    const target = await file('target.json', JSON.stringify(SNAPSHOT));
    const link = path.join(dir, 'link.json');
    await symlink(target, link);
    expect(await readSnapshot(link)).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unreadable'));
  });

  it('refuses a folder in the file’s place', async () => {
    const folder = path.join(dir, 'folder.json');
    await mkdir(folder);
    expect(await readSnapshot(folder)).toBeNull();
  });

  it('refuses text that is not JSON, and JSON that is not a snapshot', async () => {
    expect(await readSnapshot(await file('text.json', '{"v":1,'))).toBeNull();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('not_json'));
    expect(
      await readSnapshot(
        await file('other.json', JSON.stringify({ ...SNAPSHOT, v: 2 }))
      )
    ).toBeNull();
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('invalid'));
  });

  it('logs a refusal once, never the content, however often it is polled', async () => {
    const full = await file(
      'secret.json',
      JSON.stringify({ ...SNAPSHOT, v: 2, note: 'TOP-SECRET-VALUE' })
    );
    for (let i = 0; i < 5; i++) expect(await readSnapshot(full)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('TOP-SECRET-VALUE');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(dir);
  });
});
