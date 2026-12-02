import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
