import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { extractReviewText } from '@/lib/case-review/extract';
import { runChecks } from '@/lib/case-files/checks';

import { createLane, IsolateError, type Limits } from './isolate';
import nextConfig from '../../../next.config';

const PDF = 'application/pdf';
const TODAY = { today: '2026-11-25' };
const bytesOf = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));

/** Every /Pages node lists the next one twice: 2^levels paths, 2.7 KB. */
function pageTreeDag(levels: number, width = 2): Uint8Array {
  let out = '%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n';
  for (let i = 0; i < levels; i++) {
    const kids =
      i < levels - 1
        ? Array(width)
            .fill(`${i + 3} 0 R`)
            .join(' ')
        : '';
    out += `${i + 2} 0 obj\n<</Type/Pages/Count 1/Kids[${kids}]>>\nendobj\n`;
  }
  return bytesOf(`${out}trailer\n<</Root 1 0 R/Size 99>>\n%%EOF`);
}

/** An object stream that inflates to `size` bytes, in front of a good page. */
function objStmBomb(size: number, fill: string): Uint8Array {
  const packed = deflateSync(
    Buffer.concat([Buffer.from('1 0 ('), Buffer.alloc(size, fill)])
  );
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(
        `%PDF-1.5\n1 0 obj\n<</Type/ObjStm/N 1/First 4/Filter/FlateDecode/Length ${packed.length}>>\nstream\n`
      ),
      packed,
      Buffer.from(
        '\nendstream\nendobj\n2 0 obj\n<</Type/Catalog/Pages 3 0 R>>\nendobj\n' +
          '3 0 obj\n<</Type/Pages/Kids[]/Count 0>>\nendobj\n' +
          'trailer\n<</Root 2 0 R/Size 9>>\n%%EOF'
      ),
    ])
  );
}

/** The longest the event loop stood still, and the memory it cost. */
async function watched<T>(work: () => Promise<T>) {
  const before = process.memoryUsage.rss();
  let last = performance.now();
  let maxGap = 0;
  let maxRss = before;
  const tick = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    maxRss = Math.max(maxRss, process.memoryUsage.rss());
  }, 10);
  const started = performance.now();
  try {
    const value = await work();
    const took = performance.now() - started;
    maxGap = Math.max(maxGap, performance.now() - last);
    return { value, took, maxGap, grewMb: (maxRss - before) / 1024 / 1024 };
  } finally {
    clearInterval(tick);
  }
}

afterEach(() => vi.restoreAllMocks());

describe('a bomb is an unreadable file', () => {
  it.each([
    ['a page tree that is a DAG, 45 x 2', () => pageTreeDag(45)],
    ['a page tree that is a DAG, 6 x 10', () => pageTreeDag(6, 10)],
    ['an object stream of 250 MB', () => objStmBomb(250e6, ' ')],
    ['an object stream that is one long string', () => objStmBomb(60e6, 'a')],
  ])(
    '%s: the event loop keeps going, the memory is bounded',
    async (_, make) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const bytes = make();
      const { value, took, maxGap, grewMb } = await watched(() =>
        runChecks(bytes, PDF, null, TODAY)
      );
      expect(value.checks.at(-1)).toEqual({
        name: 'readable',
        ok: false,
        detail: 'unreadable',
      });
      expect(value.pages).toBeNull();
      expect(took).toBeLessThan(12_000);
      expect(maxGap).toBeLessThan(250);
      expect(grewMb).toBeLessThan(800);
    },
    20_000
  );

  it('so does the text reader', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const bytes of [pageTreeDag(45), objStmBomb(250e6, ' ')]) {
      const { value, maxGap } = await watched(() =>
        extractReviewText(bytes, PDF)
      );
      expect(value.ok).toBe(false);
      expect(maxGap).toBeLessThan(250);
    }
  }, 30_000);

  it('a good file after it is read as ever, and keeps its bytes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const doc = await PDFDocument.create();
    for (let i = 0; i < 40; i++) doc.addPage();
    const good = await doc.save();
    const [bad, ok] = await Promise.all([
      runChecks(pageTreeDag(45), PDF, null, TODAY),
      runChecks(good, PDF, null, TODAY),
    ]);
    expect(bad.ok).toBe(false);
    expect(ok).toMatchObject({ ok: true, pages: 40 });
    expect(good.byteLength).toBeGreaterThan(0);
  });
});

/** The thread itself, under its own limits, without the app's error text. */
const LIMITS: Limits = {
  timeoutMs: 5_000,
  heapMb: 64,
  externalMb: 64,
  maxInputBytes: 1024,
};

describe('createLane', () => {
  it('stops a thread that outlives its time', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = createLane({ concurrency: 1, maxQueue: 1, maxWaitMs: 1000 });
    // Passes while the thread is still starting, or loading pdf.js.
    const err = await run(
      'pdf-text',
      { bytes: new Uint8Array(8), maxPages: 1, maxChars: 1 },
      { ...LIMITS, timeoutMs: 1 }
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IsolateError);
    expect(['timeout', 'unavailable']).toContain((err as IsolateError).kind);
  });

  it('refuses an input over its size before starting a thread', async () => {
    const run = createLane({ concurrency: 1, maxQueue: 1, maxWaitMs: 1000 });
    await expect(
      run('pdf-pages', { a: [{ bytes: new Uint8Array(1025) }] }, LIMITS)
    ).rejects.toMatchObject({ kind: 'too_large', ours: false });
  });

  it('is busy, not broken, past its queue; the place comes free', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = createLane({ concurrency: 1, maxQueue: 1, maxWaitMs: 10_000 });
    const job = () =>
      run('pdf-pages', { bytes: bytesOf('%PDF-'), maxPages: 1 }, LIMITS).then(
        () => 'read',
        (e: IsolateError) => (e.ours ? e.kind : 'answered')
      );
    expect(await Promise.all([job(), job(), job()])).toEqual([
      'answered',
      'answered',
      'busy',
    ]);
    expect(await job()).toBe('answered');
  });

  it('gives up a place in line after its wait', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = createLane({ concurrency: 1, maxQueue: 5, maxWaitMs: 1 });
    const job = () =>
      run('pdf-pages', { bytes: bytesOf('%PDF-'), maxPages: 1 }, LIMITS).catch(
        (e: IsolateError) => e.kind
      );
    const [, second] = await Promise.all([job(), job()]);
    expect(second).toBe('busy');
  });

  it('a missing thread is ours', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'cwd').mockReturnValue('/nowhere');
    const run = createLane({ concurrency: 1, maxQueue: 1, maxWaitMs: 1000 });
    await expect(run('pdf-pages', {}, LIMITS)).rejects.toMatchObject({
      kind: 'unavailable',
      ours: true,
    });
  });
});

describe('the buffer budget', () => {
  const inThread = (code: string) =>
    new Promise<unknown>((resolve, reject) => {
      const file = path.join(
        process.cwd(),
        'src/lib/isolate/worker/budget.mjs'
      );
      const w = new Worker(
        `import(${JSON.stringify(file)}).then(async (m) => {
           const state = m.installBudget(64 * 1024 * 1024);
           let r; try { r = await (async () => { ${code} })(); } catch (e) { r = e.name; }
           require('node:worker_threads').parentPort.postMessage([r, state.exceeded]);
         })`,
        { eval: true, execArgv: [] }
      );
      w.once('message', resolve);
      w.once('error', reject);
    });

  it('refuses one large buffer, and everything after it', async () => {
    expect(
      await inThread(
        `try { new Uint8Array(100e6) } catch {} ; new Uint8Array(1); return 'went on'`
      )
    ).toEqual(['MemoryBudgetError', true]);
  });
  it('refuses many small ones that are kept', async () => {
    expect(
      await inThread(
        `const a = []; for (let i = 0; i < 1000; i++) a.push(new Uint16Array(50e3)); return a.length`
      )
    ).toEqual(['MemoryBudgetError', true]);
  });
  it('counts what a decompression stream puts out', async () => {
    expect(
      await inThread(
        `const z = require('node:zlib').deflateSync(Buffer.alloc(100e6));
         for await (const c of new Blob([z]).stream().pipeThrough(new DecompressionStream('deflate'))); return 'read'`
      )
    ).toEqual(['MemoryBudgetError', true]);
  });
  it('leaves ordinary use alone', async () => {
    expect(
      await inThread(
        `const b = new Uint8Array([1, 2, 3]); return [b instanceof Uint8Array, [...new Uint8Array(b.buffer, 1)], Uint8Array.from([7])[0]].flat()`
      )
    ).toEqual([[true, 2, 3, 7], false]);
  });
});

describe('the standalone build', () => {
  it('is told to take the thread and every library it loads', () => {
    const files = nextConfig.outputFileTracingIncludes?.['/**'] ?? [];
    for (const f of files.filter((x) => !x.includes('*')))
      expect(existsSync(f), f).toBe(true);
    expect(files).toContain('src/lib/isolate/worker/*.mjs');
    const code = readdirSync('src/lib/isolate/worker').map((f) =>
      readFileSync(path.join('src/lib/isolate/worker', f), 'utf8')
    );
    const libraries = code
      .flatMap((c) => [
        ...c.matchAll(/(?:from |\(import\.meta\.url\)\()'([^'./][^']*)'/g),
      ])
      .map((m) => m[1])
      .filter((m) => !m.startsWith('node:'));
    expect(new Set(libraries)).toEqual(
      new Set(['pdf-lib/dist/pdf-lib.min.js', 'unpdf'])
    );
  });

  it('starts the thread by a path no bundler follows', () => {
    const code = readFileSync('src/lib/isolate/isolate.ts', 'utf8');
    expect(code.replace(/\/\/.*/g, '')).not.toMatch(/new Worker\b/);
  });

  it('keeps the parsers off the event loop', () => {
    const app = readdirSync('src', { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
      .filter((f) =>
        /(?:from|import\()\s*'(?:pdf-lib|unpdf|pdfjs-dist)/.test(
          readFileSync(path.join('src', f), 'utf8')
        )
      );
    expect(app).toEqual([]);
  });
});
