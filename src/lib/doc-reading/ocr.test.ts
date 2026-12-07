import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bundledLangDir,
  DEFAULT_LANG_URL,
  ensureLangData,
  langSource,
  OCR_LANG_CODES,
} from './ocr';

describe('langSource', () => {
  it('reads a configured URL as a URL', () => {
    expect(langSource('https://data.example/tess', 'eng', true)).toEqual({
      kind: 'url',
      at: 'https://data.example/tess',
    });
  });

  it('reads a configured directory (file:// too) as a directory', () => {
    expect(langSource('/srv/tessdata', 'ara', true)).toEqual({
      kind: 'dir',
      at: '/srv/tessdata',
    });
    expect(langSource('file:///srv/tessdata', 'ara', false)).toEqual({
      kind: 'dir',
      at: '/srv/tessdata',
    });
  });

  it('uses the shipped copy when nothing is configured', () => {
    expect(langSource(undefined, 'eng', true, '/app')).toEqual({
      kind: 'dir',
      at: join(
        '/app',
        'node_modules',
        '@tesseract.js-data',
        'eng',
        '4.0.0_best_int'
      ),
    });
  });

  it('falls back to the CDN only when nothing is configured or shipped', () => {
    expect(langSource(undefined, 'ara', false)).toEqual({
      kind: 'url',
      at: DEFAULT_LANG_URL('ara'),
    });
  });
});

// The data is a dependency so a server with no route to the CDN still
// reads documents; next.config.ts traces these exact files into the
// standalone build.
describe('shipped language data', () => {
  it.each(OCR_LANG_CODES)('%s is installed where ocr.ts looks', (lang) => {
    expect(
      existsSync(join(bundledLangDir(lang), `${lang}.traineddata.gz`))
    ).toBe(true);
  });
});

// CodeQL (PR #59): no fixed name in the shared temp directory, which
// another local user could create first or plant a link in.
describe('ensureLangData cache', () => {
  it('defaults to a private 0700 directory with 0600 files', async () => {
    const dir = await ensureLangData({});
    expect(dir).not.toBeNull();
    expect(dir!.startsWith(join(tmpdir(), 'wacrm-tesseract-'))).toBe(true);
    expect(dir).not.toBe(join(tmpdir(), 'wacrm-tesseract'));
    expect(statSync(dir!).mode & 0o777).toBe(0o700);
    for (const lang of OCR_LANG_CODES)
      expect(statSync(join(dir!, `${lang}.traineddata`)).mode & 0o777).toBe(
        0o600
      );
    // The same directory for the rest of the process.
    expect(await ensureLangData({})).toBe(dir);
  }, 30_000);
});

// The language data is size-checked while it is read, not once it is all
// in memory: a wrong or hostile address cannot make the app buffer it.
describe('ensureLangData under the size cap', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A body of six 16 MB chunks (96 MB), each made only when pulled. */
  function endlessBody() {
    const state = { pulled: 0, cancelled: false };
    const chunk = new Uint8Array(16 * 1024 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        state.pulled++;
        controller.enqueue(chunk);
        if (state.pulled === 6) controller.close();
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { state, body };
  }

  const paths = () => ({
    langPath: 'http://lang.invalid/data',
    cachePath: mkdtempSync(join(tmpdir(), 'wacrm-ocr-test-')),
  });

  it('stops reading a body with no Content-Length once it passes the cap', async () => {
    const { state, body } = endlessBody();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body))
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await ensureLangData(paths())).toBeNull();
    expect(state.cancelled).toBe(true);
    // 40 MB cap, 16 MB chunks: three pulls, plus the stream's own read-ahead.
    expect(state.pulled).toBeLessThanOrEqual(4);
  });

  it('refuses data that unzips past its own cap, and keeps none of it', async () => {
    // 129 MiB of zeros is a download of about 130 KB.
    const bomb = gzipSync(Buffer.alloc(129 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(1024 * 1024);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array(bomb)))
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = paths();
    expect(await ensureLangData(p)).toBeNull();
    expect(readdirSync(p.cachePath)).toEqual([]);
  });

  it('reads nothing when Content-Length is already over the cap', async () => {
    const { state, body } = endlessBody();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(body, {
            headers: { 'content-length': String(41 * 1024 * 1024) },
          })
      )
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await ensureLangData(paths())).toBeNull();
    expect(state.cancelled).toBe(true);
    // Only the stream's own read-ahead, never a read of ours.
    expect(state.pulled).toBeLessThanOrEqual(1);
  });
});
