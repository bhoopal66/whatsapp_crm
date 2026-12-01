import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  MIRROR_BUCKET,
  MIRROR_FOLDER,
  mirrorFileName,
  mirrorInboundMedia,
  normalizeMimeType,
} from './mirror-inbound-media';
import {
  buildMediaPath,
  CHAT_MEDIA_MAX_BYTES as MEDIA_MAX_BYTES,
} from '@/lib/storage/upload-media';

const ACCOUNT = '11111111-2222-3333-4444-555555555555';
const MEDIA_ID = '1234567890123456';

/**
 * Minimal stand-in for `supabase.storage`. Records every upload so a
 * test can assert on the object path and the content type without a
 * Supabase project.
 */
function fakeStorage(uploadError: { message: string } | null = null) {
  const uploads: Array<{
    bucket: string;
    path: string;
    body: Uint8Array | Buffer;
    options: { contentType: string; cacheControl: string; upsert: boolean };
  }> = [];

  const storage = {
    from(bucket: string) {
      return {
        async upload(
          path: string,
          body: Uint8Array | Buffer,
          options: {
            contentType: string;
            cacheControl: string;
            upsert: boolean;
          }
        ) {
          uploads.push({ bucket, path, body, options });
          return { error: uploadError };
        },
        getPublicUrl(path: string) {
          return {
            data: { publicUrl: `https://cdn.test/storage/${bucket}/${path}` },
          };
        },
      };
    },
  };

  return { storage, uploads };
}

function fakeDownload(bytes: number, contentType = 'image/jpeg') {
  return vi.fn(async () => ({
    buffer: Buffer.alloc(bytes),
    contentType,
  }));
}

const BASE = {
  accountId: ACCOUNT,
  mediaId: MEDIA_ID,
  downloadUrl: 'https://lookaside.fbsbx.com/whatsapp/abc',
  accessToken: 'test-token',
} as const;

describe('normalizeMimeType', () => {
  it('strips parameters and lower-cases', () => {
    // What Meta actually sends for a voice note.
    expect(normalizeMimeType('audio/ogg; codecs=opus')).toBe('audio/ogg');
    expect(normalizeMimeType('IMAGE/JPEG')).toBe('image/jpeg');
  });

  it("rejects values that aren't a MIME type", () => {
    expect(normalizeMimeType(null)).toBeNull();
    expect(normalizeMimeType('')).toBeNull();
    expect(normalizeMimeType('binary')).toBeNull();
  });
});

describe('mirrorFileName', () => {
  it("keeps a document's own name so the download reads sensibly", () => {
    const name = mirrorFileName({
      mediaId: MEDIA_ID,
      mimeType: 'application/pdf',
      fileName: 'invoice.pdf',
    });
    expect(name).toBe(`${MEDIA_ID}-invoice.pdf`);
  });

  it("re-derives the extension from the MIME, not the sender's name", () => {
    // A sender-controlled ".exe" must not survive into the object path.
    const name = mirrorFileName({
      mediaId: MEDIA_ID,
      mimeType: 'application/pdf',
      fileName: '../../payload.exe',
    });
    expect(name).toBe(`${MEDIA_ID}-payload.pdf`);
  });

  it('synthesises a stamped name when there is no filename', () => {
    const name = mirrorFileName({
      mediaId: MEDIA_ID,
      mimeType: 'image/jpeg',
      messageTimestamp: '1754899200',
    });
    expect(name).toBe(`${MEDIA_ID}-image-1754899200.jpg`);
  });

  it("stays under buildMediaPath's 40-char basename cap", () => {
    // A 19-digit id is the longest Meta realistically issues; if the
    // synthesised name outgrows the cap, buildMediaPath silently
    // truncates it and the timestamp stops disambiguating anything.
    const name = mirrorFileName({
      mediaId: '1234567890123456789',
      mimeType: 'image/jpeg',
      messageTimestamp: '1754899200',
    });
    expect(name.replace(/\.[^.]+$/, '').length).toBeLessThanOrEqual(40);
  });

  it('gives every OpenWA attachment of one chat its own object', () => {
    // OpenWA ids are `<chat>/<message id>` and share a 40+ character
    // prefix per chat; cut at 40 they all landed on one object and each
    // upload overwrote the last.
    const chat = '971501234567@c.us';
    const paths = ['3EB0AAAA1111', '3EB0BBBB2222', '3EB0CCCC3333'].map((hash) =>
      buildMediaPath(
        'acc',
        mirrorFileName({
          mediaId: `${chat}/false_${chat}_${hash}`,
          mimeType: 'application/pdf',
          fileName: 'passport.pdf',
        }),
        null,
        MIRROR_FOLDER
      )
    );
    expect(new Set(paths).size).toBe(3);
    // Stable across a redelivery, and the key is still hidden from the
    // download name (basenameFromUrl strips a leading run of digits).
    const again = mirrorFileName({
      mediaId: `${chat}/false_${chat}_3EB0AAAA1111`,
      mimeType: 'application/pdf',
      fileName: 'passport.pdf',
    });
    expect(paths[0].endsWith(again)).toBe(true);
    expect(again).toMatch(/^\d{20}-passport\.pdf$/);
  });

  it('falls back to a .bin extension for an unknown MIME', () => {
    const name = mirrorFileName({
      mediaId: MEDIA_ID,
      mimeType: 'application/x-nonsense',
      messageTimestamp: '1754899200',
    });
    expect(name).toBe(`${MEDIA_ID}-document-1754899200.bin`);
  });
});

describe('mirrorInboundMedia', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uploads to chat-media and returns the durable public URL', async () => {
    const { storage, uploads } = fakeStorage();
    const download = fakeDownload(1024);

    const url = await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'image/jpeg',
      fileSize: 1024,
      messageTimestamp: '1754899200',
      download,
    });

    expect(uploads).toHaveLength(1);
    expect(uploads[0].bucket).toBe(MIRROR_BUCKET);
    expect(uploads[0].path).toBe(
      `account-${ACCOUNT}/inbound/${MEDIA_ID}-image-1754899200.jpg`
    );
    expect(uploads[0].options.contentType).toBe('image/jpeg');
    expect(url).toBe(
      `https://cdn.test/storage/chat-media/account-${ACCOUNT}/inbound/${MEDIA_ID}-image-1754899200.jpg`
    );
  });

  it("returns a browser-reachable URL, not the server's internal origin", async () => {
    // The mirror runs on the server, where `getPublicUrl` composes links
    // from SUPABASE_INTERNAL_URL. Persisting that verbatim gave every
    // inbound photo and voice note a `http://localhost:8000/...` src: a
    // broken image and a player that never starts, even though the
    // bytes uploaded perfectly.
    const prevInternal = process.env.SUPABASE_INTERNAL_URL;
    const prevPublic = process.env.NEXT_PUBLIC_SUPABASE_URL;
    process.env.SUPABASE_INTERNAL_URL = 'http://localhost:8000';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://tunnel.test/supabase';

    try {
      const internalStorage = {
        from(bucket: string) {
          return {
            async upload() {
              return { error: null };
            },
            getPublicUrl(path: string) {
              return {
                data: {
                  publicUrl: `http://localhost:8000/storage/v1/object/public/${bucket}/${path}`,
                },
              };
            },
          };
        },
      };

      const url = await mirrorInboundMedia({
        ...BASE,
        storage: internalStorage as unknown as Parameters<
          typeof mirrorInboundMedia
        >[0]['storage'],
        mimeType: 'image/jpeg',
        fileSize: 1024,
        messageTimestamp: '1754899200',
        download: fakeDownload(1024),
      });

      expect(url).toBe(
        `https://tunnel.test/supabase/storage/v1/object/public/${MIRROR_BUCKET}/account-${ACCOUNT}/inbound/${MEDIA_ID}-image-1754899200.jpg`
      );
      expect(url).not.toContain('localhost');
    } finally {
      process.env.SUPABASE_INTERNAL_URL = prevInternal;
      process.env.NEXT_PUBLIC_SUPABASE_URL = prevPublic;
    }
  });

  it("writes the same path on a redelivery, so a retry can't orphan a copy", async () => {
    const { storage, uploads } = fakeStorage();
    const args = {
      ...BASE,
      storage,
      mimeType: 'image/jpeg' as const,
      messageTimestamp: '1754899200',
      download: fakeDownload(1024),
    };

    await mirrorInboundMedia(args);
    await mirrorInboundMedia(args);

    expect(uploads).toHaveLength(2);
    expect(uploads[0].path).toBe(uploads[1].path);
    // upsert, so the second write replaces rather than erroring.
    expect(uploads[1].options.upsert).toBe(true);
  });

  it('strips MIME parameters before handing the type to Storage', async () => {
    // The bucket's allowed_mime_types is an exact-match list, so an
    // unstripped `audio/ogg; codecs=opus` would be rejected outright.
    const { storage, uploads } = fakeStorage();

    await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'audio/ogg; codecs=opus',
      download: fakeDownload(2048, 'audio/ogg; codecs=opus'),
    });

    expect(uploads[0].options.contentType).toBe('audio/ogg');
    expect(uploads[0].path).toMatch(/\.ogg$/);
  });

  it("keeps a customer's zip as a zip, named after the file", async () => {
    // Before migration 209 chat-media refused application/x-zip-compressed
    // and the message kept no file at all.
    const { storage, uploads } = fakeStorage();
    const url = await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'application/x-zip-compressed',
      fileName: 'FAB-MGT AUTO SPARE PARTS.zip',
      download: fakeDownload(4096, 'application/zip'),
    });
    expect(url).not.toBeNull();
    expect(uploads[0].options.contentType).toBe('application/x-zip-compressed');
    expect(uploads[0].path).toMatch(/\.zip$/);
  });

  it('stores a type the bucket does not take as a download instead of losing it', async () => {
    const { storage, uploads } = fakeStorage();
    await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'application/x-unknown-thing',
      download: fakeDownload(4096, 'application/x-unknown-thing'),
    });
    expect(uploads[0].options.contentType).toBe('application/octet-stream');
  });

  it('skips oversized media without downloading it', async () => {
    const { storage, uploads } = fakeStorage();
    const download = fakeDownload(1024);

    const url = await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'application/pdf',
      fileSize: MEDIA_MAX_BYTES + 1,
      download,
    });

    expect(url).toBeNull();
    expect(download).not.toHaveBeenCalled();
    expect(uploads).toHaveLength(0);
  });

  it('keeps a file of up to 100 MB (379): the 27.8 MB group document of 2026-11-30', async () => {
    expect(MEDIA_MAX_BYTES).toBe(100 * 1024 * 1024);
    const { storage, uploads } = fakeStorage();
    const download = fakeDownload(27_827_553, 'application/pdf');

    const url = await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'application/pdf',
      fileSize: 27_827_553,
      download,
    });

    expect(url).not.toBeNull();
    expect(download).toHaveBeenCalledTimes(1);
    expect(uploads).toHaveLength(1);
  });

  it('skips media that turns out oversized once downloaded', async () => {
    // Meta's file_size is advisory; the transfer is the truth.
    const { storage, uploads } = fakeStorage();

    const url = await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'video/mp4',
      fileSize: 1024,
      download: fakeDownload(MEDIA_MAX_BYTES + 1, 'video/mp4'),
    });

    expect(url).toBeNull();
    expect(uploads).toHaveLength(0);
  });

  it('returns null when Storage refuses the upload', async () => {
    // e.g. a document whose MIME is outside the bucket's allow-list.
    const { storage } = fakeStorage({ message: 'mime type not supported' });

    const url = await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'application/x-7z-compressed',
      download: fakeDownload(1024, 'application/x-7z-compressed'),
    });

    expect(url).toBeNull();
  });

  it('returns null instead of throwing when the download fails', async () => {
    // The caller is the Meta webhook: a throw here would surface as a
    // failed delivery and have Meta retry the whole message.
    const { storage } = fakeStorage();

    const url = await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: 'image/png',
      download: vi.fn(async () => {
        throw new Error('Media download failed: 404');
      }),
    });

    expect(url).toBeNull();
  });

  it("falls back to the download's content type when Meta gave none", async () => {
    const { storage, uploads } = fakeStorage();

    await mirrorInboundMedia({
      ...BASE,
      storage,
      mimeType: null,
      download: fakeDownload(1024, 'image/png'),
    });

    expect(uploads[0].options.contentType).toBe('image/png');
  });
});
