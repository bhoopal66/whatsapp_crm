import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { buildZip, type TestZipEntry } from './test-zip';
import {
  CHAT_JSON_MAX_BYTES,
  isSafeEntryName,
  MEDIA_ENTRY_MAX_BYTES,
  MEDIA_TOTAL_MAX_BYTES,
  readExtractorZip,
  WaHistoryZipError,
} from './zip';

const dir = mkdtempSync(join(tmpdir(), 'wa-history-zip-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
function zipFile(entries: TestZipEntry[], opts?: { declaredCount?: number }) {
  const p = join(dir, `t${n++}.zip`);
  writeFileSync(p, buildZip(entries, opts));
  return p;
}

const CHAT = '{"971500000001@s.whatsapp.net":{"messages":{}}}';
const MANIFEST = JSON.stringify({
  upstream: '66e0161',
  jids: ['971500000001@s.whatsapp.net'],
  messages: 0,
  media_found: 1,
  media_missing: ['Media/x.jpg'],
});
const base: TestZipEntry[] = [
  { name: 'chat.json', data: CHAT, deflate: true },
  { name: 'manifest.json', data: MANIFEST },
];

async function codeOf(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(WaHistoryZipError);
    return (err as WaHistoryZipError).code;
  }
  return 'resolved';
}

describe('readExtractorZip', () => {
  it('reads chat.json, the manifest and streams media', async () => {
    const z = await readExtractorZip(
      zipFile([
        ...base,
        { name: 'media/WhatsApp Images/IMG-1.jpg', data: 'jpegbytes' },
        { name: 'media/', data: '' },
      ])
    );
    expect(z.takeJson()).toEqual({ chatJson: CHAT, callsJson: null });
    // Handed over once: the zip keeps no copy of the text.
    expect(() => z.takeJson()).toThrow(WaHistoryZipError);
    expect(z.chatSha256).toBe(createHash('sha256').update(CHAT).digest('hex'));
    expect(z.manifest).toEqual({
      upstream: '66e0161',
      jids: ['971500000001@s.whatsapp.net'],
      messages: 0,
      mediaFound: 1,
      mediaMissing: ['Media/x.jpg'],
    });
    expect([...z.media.keys()]).toEqual(['media/WhatsApp Images/IMG-1.jpg']);
    expect(z.media.get('media/WhatsApp Images/IMG-1.jpg')?.size).toBe(9);
    const chunks: Buffer[] = [];
    for await (const c of await z.openMedia('media/WhatsApp Images/IMG-1.jpg'))
      chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('jpegbytes');
    expect(await codeOf(z.openMedia('chat.json'))).toBe('bad_zip');
    z.close();
  });

  it.each([
    ['absolute', '/etc/passwd'],
    ['drive letter', 'C:/x'],
    ['dot-dot', 'media/../../x'],
    ['backslash', 'media\\x.jpg'],
    ['NUL byte', 'media/a\0.jpg'],
  ])('refuses an %s entry name', async (_label, name) => {
    expect(
      await codeOf(readExtractorZip(zipFile([...base, { name, data: 'x' }])))
    ).toBe('unsafe_entry');
  });

  it('refuses a symlink entry', async () => {
    const p = zipFile([
      ...base,
      { name: 'media/link.jpg', data: '/etc/passwd', mode: 0o120777 },
    ]);
    expect(await codeOf(readExtractorZip(p))).toBe('unsafe_entry');
  });

  it('refuses a duplicate name', async () => {
    const p = zipFile([...base, { name: 'chat.json', data: '{}' }]);
    expect(await codeOf(readExtractorZip(p))).toBe('duplicate_entry');
  });

  it('caps the entry count', async () => {
    const p = zipFile([...base, { name: 'media/a', data: 'a' }]);
    expect(await codeOf(readExtractorZip(p, { maxEntries: 2 }))).toBe(
      'too_many_entries'
    );
  });

  it('caps chat.json', async () => {
    expect(
      await codeOf(readExtractorZip(zipFile(base), { chatMaxBytes: 10 }))
    ).toBe('chat_too_large');
  });

  it('refuses a chat.json just over 64 MiB by default', async () => {
    expect(CHAT_JSON_MAX_BYTES).toBe(64 * 1024 ** 2);
    // Only the declared size is large: refused before a byte is read.
    const sized = (declaredSize: number) =>
      readExtractorZip(
        zipFile([
          { name: 'chat.json', data: CHAT, deflate: true, declaredSize },
          { name: 'manifest.json', data: MANIFEST },
        ])
      );
    expect(await codeOf(sized(CHAT_JSON_MAX_BYTES + 1))).toBe('chat_too_large');
    // At the cap it is read (and then caught lying about its size).
    expect(await codeOf(sized(CHAT_JSON_MAX_BYTES))).toBe('bad_zip');
  });

  it('refuses an entry whose bytes do not match its declared size', async () => {
    const p = zipFile([
      { name: 'chat.json', data: CHAT, deflate: true, declaredSize: 5 },
      { name: 'manifest.json', data: MANIFEST },
    ]);
    expect(await codeOf(readExtractorZip(p))).toBe('bad_zip');
  });

  it('needs chat.json and a JSON manifest', async () => {
    expect(await codeOf(readExtractorZip(zipFile([base[1]])))).toBe(
      'missing_chat'
    );
    expect(await codeOf(readExtractorZip(zipFile([base[0]])))).toBe(
      'bad_manifest'
    );
    expect(
      await codeOf(
        readExtractorZip(
          zipFile([base[0], { name: 'manifest.json', data: 'nope' }])
        )
      )
    ).toBe('bad_manifest');
  });

  it('reads calls.json when present, capped, and null when absent', async () => {
    const calls = '[{"key_id":"c1","timestamp":1700000000}]';
    const z = await readExtractorZip(
      zipFile([...base, { name: 'calls.json', data: calls, deflate: true }])
    );
    expect(z.takeJson().callsJson).toBe(calls);
    z.close();
    const none = await readExtractorZip(zipFile(base));
    expect(none.takeJson().callsJson).toBeNull();
    none.close();
    expect(
      await codeOf(
        readExtractorZip(
          zipFile([...base, { name: 'calls.json', data: calls }]),
          { callsMaxBytes: 10 }
        )
      )
    ).toBe('calls_too_large');
  });

  it('caps one media entry and all media together', async () => {
    const media = (sizes: number[]) =>
      zipFile([
        ...base,
        ...sizes.map((n, i) => ({
          name: `media/f${i}.bin`,
          data: 'x'.repeat(n),
        })),
      ]);
    const limits = { mediaEntryMaxBytes: 10, mediaTotalMaxBytes: 25 };
    expect(await codeOf(readExtractorZip(media([11]), limits))).toBe(
      'too_large'
    );
    expect(await codeOf(readExtractorZip(media([10, 10, 6]), limits))).toBe(
      'too_large'
    );
    // At both caps it is read.
    const z = await readExtractorZip(media([10, 10, 5]), limits);
    expect(z.media.size).toBe(3);
    z.close();
    // Only the declared size is large: refused before a byte is read.
    expect(MEDIA_ENTRY_MAX_BYTES).toBe(2 * 1024 ** 3);
    expect(MEDIA_TOTAL_MAX_BYTES).toBe(8 * 1024 ** 3);
    const declared = (declaredSize: number) =>
      zipFile([
        ...base,
        { name: 'media/v.mp4', data: 'x', deflate: true, declaredSize },
      ]);
    expect(
      await codeOf(readExtractorZip(declared(MEDIA_ENTRY_MAX_BYTES + 1)))
    ).toBe('too_large');
  });

  it('refuses a file that is not a zip', async () => {
    const p = join(dir, 'not.zip');
    writeFileSync(p, 'hello');
    expect(await codeOf(readExtractorZip(p))).toBe('bad_zip');
  });

  it('isSafeEntryName allows ordinary names with dots', () => {
    expect(isSafeEntryName('media/Documents/report..final.pdf')).toBe(true);
    expect(isSafeEntryName('media/..')).toBe(false);
  });
});
