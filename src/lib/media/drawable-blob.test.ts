import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetMediaBlobCache, loadMediaBlob } from './blob-cache';
import { loadDrawableBlob, PictureTooLargeError } from './drawable-blob';

const URL_1 = '/api/whatsapp/media/1';

function png(width: number, height: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(64);
  b.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13]);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  const v = new DataView(b.buffer);
  v.setUint32(16, width);
  v.setUint32(20, height);
  return b;
}
const answer = (body: BodyInit, type: string) =>
  vi.fn(async () => new Response(body, { headers: { 'content-type': type } }));

beforeEach(() => __resetMediaBlobCache());

describe('loadDrawableBlob', () => {
  it('refuses a picture that claims a billion pixels', async () => {
    const fetchImpl = answer(png(40_000, 30_000), 'image/png');
    await expect(loadDrawableBlob(URL_1, fetchImpl)).rejects.toBeInstanceOf(
      PictureTooLargeError
    );
    // Its bytes are kept for the download.
    expect((await loadMediaBlob(URL_1, fetchImpl)).size).toBe(64);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('whatever type it was declared as: an <img> goes by the bytes', async () => {
    await expect(
      loadDrawableBlob(
        URL_1,
        answer(png(40_000, 30_000), 'application/octet-stream')
      )
    ).rejects.toBeInstanceOf(PictureTooLargeError);
  });

  it('hands on an ordinary picture, and one whose size it cannot read', async () => {
    const photo = await loadDrawableBlob(
      URL_1,
      answer(png(4000, 3000), 'image/png')
    );
    expect(photo.size).toBe(64);
    const other = await loadDrawableBlob(
      '/api/whatsapp/media/2',
      answer('?', 'image/x-unknown')
    );
    expect(other.size).toBe(1);
  });

  // The test environment cannot mount the hook.
  it('is what every drawn chat picture is loaded with', () => {
    const hook = readFileSync('src/hooks/use-media-blob-url.ts', 'utf8');
    expect(hook).toMatch(/\bloadDrawableBlob\(url\)/);
    expect(hook).not.toMatch(/\bloadMediaBlob\(/);
  });
});
