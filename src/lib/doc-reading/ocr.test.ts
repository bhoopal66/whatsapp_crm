import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  bundledLangDir,
  DEFAULT_LANG_URL,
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
