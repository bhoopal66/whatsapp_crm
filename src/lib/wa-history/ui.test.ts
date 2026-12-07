import { describe, expect, it } from 'vitest';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import {
  WA_HISTORY_ERROR_CODES,
  WA_HISTORY_LIMITS,
  errorMessageKey,
  formatBytes,
  importRequestFiles,
  isHexKey,
  keyMode,
  messageKind,
  messagesUrl,
  mediaPresentation,
  mediaUrlOptions,
  reactionList,
  routeErrorKey,
  shouldPoll,
  startRequestBody,
  uploadPercent,
  validateImportForm,
  waHistoryUrls,
  type PickedFiles,
} from './ui';

const KEY = 'a'.repeat(64);
const none: PickedFiles = {
  backup: null,
  key_file: null,
  wa_db: null,
  media: null,
};

describe('limits', () => {
  it('match the extractor: 1 GiB, 1 KiB, 256 MiB, 4 GiB', () => {
    expect(WA_HISTORY_LIMITS).toEqual({
      backup: 1024 ** 3,
      key_file: 1024,
      wa_db: 256 * 1024 ** 2,
      media: 4 * 1024 ** 3,
    });
    expect(formatBytes(WA_HISTORY_LIMITS.backup)).toBe('1 GB');
    expect(formatBytes(WA_HISTORY_LIMITS.key_file)).toBe('1 KB');
    expect(formatBytes(WA_HISTORY_LIMITS.wa_db)).toBe('256 MB');
    expect(formatBytes(WA_HISTORY_LIMITS.media)).toBe('4 GB');
  });
});

describe('keyMode / isHexKey', () => {
  it('crypt15 types a key, crypt12/14 pick a key file, plain has none', () => {
    expect(keyMode('android_crypt15')).toBe('hex');
    expect(keyMode('android_crypt14')).toBe('file');
    expect(keyMode('android_crypt12')).toBe('file');
    expect(keyMode('android_plain')).toBe('none');
  });
  it('accepts 64 hex with spaces and capitals, nothing else', () => {
    expect(isHexKey(KEY)).toBe(true);
    expect(isHexKey(`${'AB12 '.repeat(16)}`)).toBe(true);
    expect(isHexKey('a'.repeat(63))).toBe(false);
    expect(isHexKey('a'.repeat(65))).toBe(false);
    expect(isHexKey(`${'a'.repeat(63)}g`)).toBe(false);
    expect(isHexKey('')).toBe(false);
  });
});

describe('validateImportForm', () => {
  it('needs a backup, and a valid key for crypt15', () => {
    expect(
      validateImportForm({ source: 'android_crypt15', files: none, hexKey: '' })
    ).toEqual([{ kind: 'missing', slot: 'backup' }, { kind: 'bad_key' }]);
  });
  it('needs a key file for crypt12/14 and ignores the typed key', () => {
    expect(
      validateImportForm({
        source: 'android_crypt14',
        files: { ...none, backup: { size: 10 } },
        hexKey: '',
      })
    ).toEqual([{ kind: 'missing', slot: 'key_file' }]);
  });
  it('passes a plain backup alone, ignoring a stray key file', () => {
    expect(
      validateImportForm({
        source: 'android_plain',
        files: { ...none, backup: { size: 10 }, key_file: { size: 99999 } },
        hexKey: '',
      })
    ).toEqual([]);
  });
  it('refuses a file over its limit or empty, and allows one at the limit', () => {
    expect(
      validateImportForm({
        source: 'android_crypt12',
        files: {
          backup: { size: WA_HISTORY_LIMITS.backup },
          key_file: { size: 1025 },
          wa_db: { size: 0 },
          media: { size: WA_HISTORY_LIMITS.media + 1 },
        },
        hexKey: '',
      })
    ).toEqual([
      { kind: 'too_large', slot: 'key_file' },
      { kind: 'empty', slot: 'wa_db' },
      { kind: 'too_large', slot: 'media' },
    ]);
  });
});

describe('request bodies', () => {
  it('sends only the sizes of the files the source uses', () => {
    const files = {
      backup: { size: 5 },
      key_file: { size: 1 },
      wa_db: null,
      media: { size: 7 },
    };
    expect(importRequestFiles('android_crypt15', files)).toEqual({
      backup: { size: 5 },
      media: { size: 7 },
    });
    expect(importRequestFiles('android_crypt12', files)).toEqual({
      backup: { size: 5 },
      key_file: { size: 1 },
      media: { size: 7 },
    });
  });
  it('puts the key in start only for crypt15, normalised', () => {
    expect(startRequestBody('android_crypt15', ` ${'AB'.repeat(32)} `)).toEqual(
      { key: 'ab'.repeat(32) }
    );
    expect(startRequestBody('android_crypt14', KEY)).toEqual({});
    expect(startRequestBody('android_plain', KEY)).toEqual({});
  });
});

describe('error keys', () => {
  it('maps every stored code to itself and anything else to generic', () => {
    for (const c of WA_HISTORY_ERROR_CODES) expect(errorMessageKey(c)).toBe(c);
    expect(WA_HISTORY_ERROR_CODES).toContain('no_disk_space');
    expect(errorMessageKey('something_new')).toBe('generic');
    expect(errorMessageKey(null)).toBe('generic');
    expect(errorMessageKey(undefined)).toBe('generic');
  });
  it('maps route errors, and generic for the rest', () => {
    expect(routeErrorKey('import_running')).toBe('import_running');
    expect(routeErrorKey('extractor_not_configured')).toBe(
      'extractor_not_configured'
    );
    expect(routeErrorKey('Forbidden')).toBe('generic');
    expect(routeErrorKey(42)).toBe('generic');
  });
});

describe('error catalogue', () => {
  it('has a line for every error code in every language', () => {
    for (const cat of [en, ar, ko]) {
      const errors = cat.WaHistory.errors as Record<string, string>;
      for (const c of WA_HISTORY_ERROR_CODES) expect(errors[c], c).toBeTruthy();
    }
  });
});

describe('shouldPoll', () => {
  it('polls while anything is queued or running', () => {
    expect(shouldPoll(null)).toBe(false);
    expect(shouldPoll([])).toBe(false);
    expect(shouldPoll([{ status: 'done' }, { status: 'failed' }])).toBe(false);
    expect(shouldPoll([{ status: 'done' }, { status: 'queued' }])).toBe(true);
    expect(shouldPoll([{ status: 'running' }])).toBe(true);
  });
});

describe('messages', () => {
  it('unknown kinds read as other', () => {
    expect(messageKind('voice')).toBe('voice');
    expect(messageKind('poll')).toBe('other');
    expect(messageKind(null)).toBe('other');
  });
  it('presents media by kind, then MIME', () => {
    expect(mediaPresentation('sticker', 'image/webp')).toBe('image');
    expect(mediaPresentation('voice', null)).toBe('audio');
    expect(mediaPresentation('document', 'image/png')).toBe('image');
    expect(mediaPresentation('document', 'application/pdf')).toBe('file');
  });
  it('never presents SVG or a non-media MIME inline, whatever the kind', () => {
    for (const kind of ['image', 'sticker', 'document', 'video'])
      for (const mime of ['image/svg+xml', 'IMAGE/SVG+XML', 'image/svg'])
        expect(mediaPresentation(kind, mime)).toBe('file');
    expect(mediaPresentation('image', 'text/html')).toBe('file');
    expect(mediaPresentation('sticker', 'application/octet-stream')).toBe(
      'file'
    );
    expect(mediaPresentation('video', 'application/xml')).toBe('file');
    expect(mediaPresentation('audio', 'text/plain')).toBe('file');
    expect(mediaPresentation('image', null)).toBe('image');
    expect(mediaPresentation('video', 'video/mp4')).toBe('video');
    expect(mediaPresentation('voice', 'audio/ogg')).toBe('audio');
  });
  it('decides from the sanitised type, never the raw claim', () => {
    expect(mediaPresentation('document', 'image/png')).toBe('image');
    expect(mediaPresentation('document', 'IMAGE/JPEG')).toBe('image');
    expect(mediaPresentation('document', 'image/png; charset=utf-8')).toBe(
      'image'
    );
    expect(mediaPresentation('image', 'image/svg+xml')).toBe('file');
    expect(mediaPresentation('image', 'text/html')).toBe('file');
    expect(mediaPresentation('image', 'image/png, text/html')).toBe('file');
    expect(mediaPresentation('document', 'video/mp4')).toBe('video');
    expect(mediaPresentation('document', 'audio/ogg; codecs=opus')).toBe(
      'audio'
    );
    expect(mediaPresentation('image', null)).toBe('image');
    expect(mediaPresentation('document', null)).toBe('file');
  });
  it('signs a file as a download, named when known; inline media plainly', () => {
    expect(mediaUrlOptions('file', 'x.svg')).toEqual({ download: 'x.svg' });
    expect(mediaUrlOptions('file', null)).toEqual({ download: true });
    expect(mediaUrlOptions('file', '')).toEqual({ download: true });
    expect(mediaUrlOptions('image', 'a.png')).toBeUndefined();
    expect(mediaUrlOptions('video', null)).toBeUndefined();
    expect(mediaUrlOptions('audio', null)).toBeUndefined();
  });
  it('counts reactions from a sender map or a list', () => {
    expect(reactionList({ a: '👍', b: '👍', c: '❤️' })).toEqual([
      ['👍', 2],
      ['❤️', 1],
    ]);
    expect(reactionList(['😂', { emoji: '😂' }, 3, null])).toEqual([['😂', 2]]);
    expect(reactionList(null)).toEqual([]);
    expect(reactionList('👍')).toEqual([]);
  });
  it('builds the page URL', () => {
    expect(messagesUrl('c 1')).toBe('/api/contacts/c%201/wa-history/messages');
    expect(
      messagesUrl('c', { before: '2026-01-01T00:00:00Z', q: ' hi ', limit: 50 })
    ).toBe(
      '/api/contacts/c/wa-history/messages?before=2026-01-01T00%3A00%3A00Z&q=hi&limit=50'
    );
  });
  it('upload percent stays in 0–100', () => {
    expect(uploadPercent(0, 0)).toBe(0);
    expect(uploadPercent(50, 200)).toBe(25);
    expect(uploadPercent(300, 200)).toBe(100);
  });
});

describe('waHistoryUrls.uploadToken', () => {
  it('names the import route, each id encoded', () => {
    expect(waHistoryUrls.uploadToken('c/1', 'i?2')).toBe(
      '/api/contacts/c%2F1/wa-history/imports/i%3F2/upload-token'
    );
  });
});
