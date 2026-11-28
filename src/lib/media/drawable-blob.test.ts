import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetMediaBlobCache,
  loadMediaBlob,
  MediaResponseError,
} from './blob-cache';
import {
  loadDrawableBlob,
  mediaFailure,
  PictureTooLargeError,
} from './drawable-blob';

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

  it('refuses a JPEG whose size is past the bytes it reads', async () => {
    // 300 KB of colour profile, then a frame that claims 65500 x 65500.
    const head = [0xff, 0xd8];
    for (let i = 0; i < 5; i++)
      head.push(0xff, 0xe2, 0xff, 0xff, ...new Array(65533).fill(0x41));
    const frame = [0xff, 0xc0, 0, 17, 8, 0xff, 0xdc, 0xff, 0xdc, 3];
    const bomb = Uint8Array.from([...head, ...frame, 0xff, 0xd9]);
    await expect(
      loadDrawableBlob(URL_1, answer(bomb, 'image/jpeg'))
    ).rejects.toBeInstanceOf(PictureTooLargeError);
    const photo = Uint8Array.from([
      0xff,
      0xd8,
      ...frame.slice(0, 5),
      0x0b,
      0xb8,
      0x0f,
      0xa0,
      3,
      0xff,
      0xd9,
    ]);
    expect(
      (
        await loadDrawableBlob(
          '/api/whatsapp/media/3',
          answer(photo, 'image/jpeg')
        )
      ).size
    ).toBe(photo.length);
  });

  // The test environment cannot mount the hook.
  it('is what every drawn chat picture is loaded with', () => {
    const hook = readFileSync('src/hooks/use-media-blob-url.ts', 'utf8');
    expect(hook).toMatch(/\bloadDrawableBlob\(url\)/);
    expect(hook).not.toMatch(/\bloadMediaBlob\(/);
  });
});

describe('mediaFailure', () => {
  it('shows a 413 from the route as too large, so it offers a download', () => {
    expect(mediaFailure(new MediaResponseError(413))).toBe('tooLarge');
    expect(mediaFailure(new PictureTooLargeError())).toBe('tooLarge');
  });
  it('shows any other failure as an error to retry', () => {
    expect(mediaFailure(new MediaResponseError(502))).toBe('error');
    expect(mediaFailure(new Error('offline'))).toBe('error');
  });
});
