import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ExtractOutcome, ExtractRequest } from './extractor-client';
import {
  batchRows,
  RUN_MAX_MS,
  runImport,
  type WaHistoryAdmin,
} from './run-import';
import { buildZip, type TestZipEntry } from './test-zip';

vi.mock('./extractor-client', async (orig) => ({
  ...(await orig<typeof import('./extractor-client')>()),
  extractHistory: vi.fn(),
}));
vi.mock('./zip', async (orig) => {
  const real = await orig<typeof import('./zip')>();
  return {
    ...real,
    readExtractorZip: vi.fn(
      async (...a: Parameters<typeof real.readExtractorZip>) => {
        const z = await real.readExtractorZip(...a);
        const close = z.close;
        return {
          ...z,
          close: () => {
            closes.push(1);
            close();
          },
        };
      }
    ),
  };
});
const closes: number[] = [];
const { extractHistory } = await import('./extractor-client');
const extract = vi.mocked(extractHistory);

const PHONE = '971500000001';
const JID = `${PHONE}@s.whatsapp.net`;
const KEY = 'ab'.repeat(32);
const ACCOUNT = 'acc-1';
const CONTACT = 'con-1';
const IMPORT = 'imp-1';
const PREFIX = `account-${ACCOUNT}/staging/${IMPORT}`;
const STAGED = ['backup', 'key_file', 'wa_db', 'media'].map(
  (p) => `${PREFIX}/${p}`
);
const MANIFEST = JSON.stringify({ jids: [JID], messages: 0 });

function msg(
  id: string,
  extra: Record<string, unknown> = {}
): [string, Record<string, unknown>] {
  return [
    id,
    {
      key_id: id,
      from_me: false,
      timestamp: 1_700_000_000,
      message_type: 0,
      data: `hello ${id}`,
      ...extra,
    },
  ];
}
function chatJson(messages: [string, Record<string, unknown>][], jid = JID) {
  return JSON.stringify({
    [jid]: { name: 'Customer', messages: Object.fromEntries(messages) },
  });
}

/** Each extractor call writes this zip into a fresh temp dir. */
let zipEntries: TestZipEntry[] = [];
let outcome: ExtractOutcome | null = null;
const dirs: string[] = [];
let requests: ExtractRequest[] = [];

function setZip(chat: string, more: TestZipEntry[] = []) {
  zipEntries = [
    { name: 'chat.json', data: chat, deflate: true },
    { name: 'manifest.json', data: MANIFEST },
    ...more,
  ];
}

type Result = { data?: unknown; error: unknown };
const HANG = Symbol('hang');
interface Mock {
  admin: WaHistoryAdmin;
  rpc: ReturnType<typeof vi.fn>;
  uploads: { bucket: string; path: string; body: string; opts: unknown }[];
  /** Every upload call, answered or not: its path. */
  attempts: string[];
  removed: { bucket: string; paths: string[] }[];
  calls: unknown[][];
}

function makeAdmin(
  opts: {
    list?: () => Result;
    upload?: (path: string) => Result | typeof HANG;
    finish?: (status: string) => Result | Promise<Result>;
    beat?: () => Result | Promise<Result>;
    add?: () => Result | Promise<Result>;
  } = {}
): Mock {
  const calls: unknown[][] = [];
  const uploads: Mock['uploads'] = [];
  const attempts: string[] = [];
  const removed: Mock['removed'] = [];
  // Like supabase-js: the call is a thenable with `abortSignal`.
  const answer = async (name: string, params: Record<string, unknown>) => {
    if (name === 'wa_history_messages_add') {
      if (opts.add) return opts.add();
      const rows = params.p_rows as unknown[];
      return { data: { inserted: rows.length - 1, duplicate: 1 }, error: null };
    }
    if (name === 'wa_history_import_finish' && opts.finish)
      return opts.finish(params.p_status as string);
    if (name === 'wa_history_import_heartbeat' && opts.beat) return opts.beat();
    return { data: null, error: null };
  };
  const rpc = vi.fn((name: string, params: Record<string, unknown>) => {
    calls.push(['rpc', name, params]);
    const p = answer(name, params);
    return Object.assign(p, { abortSignal: () => p });
  });
  const from = (bucket: string) => ({
    list: async (...a: unknown[]) => {
      calls.push(['list', bucket, ...a]);
      return (
        opts.list?.() ?? {
          data: [
            { name: 'backup', metadata: { size: 11 } },
            { name: 'media', metadata: { size: 4 } },
          ],
          error: null,
        }
      );
    },
    download: (path: string) => {
      calls.push(['download', bucket, path]);
      return {
        asStream: async () => ({
          data: new Blob([
            path.endsWith('backup') ? 'backupbytes' : 'zzzz',
          ]).stream(),
          error: null,
        }),
      };
    },
    upload: async (path: string, body: AsyncIterable<Buffer>, o: unknown) => {
      attempts.push(path);
      if (opts.upload?.(path) === HANG) return new Promise(() => {});
      const chunks: Buffer[] = [];
      for await (const c of body) chunks.push(c);
      calls.push(['upload', bucket, path, o]);
      uploads.push({
        bucket,
        path,
        body: Buffer.concat(chunks).toString(),
        opts: o,
      });
      return (
        (opts.upload?.(path) as Result | undefined) ?? {
          data: { path },
          error: null,
        }
      );
    },
    remove: async (paths: string[]) => {
      calls.push(['remove', bucket, paths]);
      removed.push({ bucket, paths });
      return { data: [], error: null };
    },
  });
  const admin = { rpc, storage: { from } } as unknown as WaHistoryAdmin;
  return { admin, rpc, uploads, attempts, removed, calls };
}

function run(m: Mock, key: string | null = KEY) {
  return runImport({
    admin: m.admin,
    accountId: ACCOUNT,
    contactId: CONTACT,
    importId: IMPORT,
    source: 'android_crypt15',
    phoneDigits: PHONE,
    key,
    config: { url: 'http://wa-extractor:8080', token: 't' },
  });
}

const finishes = (m: Mock) =>
  m.rpc.mock.calls.filter((c) => c[0] === 'wa_history_import_finish');
const adds = (m: Mock) =>
  m.rpc.mock.calls.filter((c) => c[0] === 'wa_history_messages_add');
const addedRows = (m: Mock) =>
  adds(m).flatMap(
    (c) => (c[1] as { p_rows: Record<string, unknown>[] }).p_rows
  );

function expectCleanedUp(m: Mock) {
  expect(closes).toHaveLength(dirs.length);
  expect(m.removed).toEqual([{ bucket: 'wa-history-staging', paths: STAGED }]);
  for (const d of dirs) expect(existsSync(d)).toBe(false);
}

let logs: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  outcome = null;
  requests = [];
  dirs.length = 0;
  closes.length = 0;
  setZip(chatJson([msg('m1')]));
  logs = (['log', 'info', 'warn', 'error'] as const).map((k) =>
    vi.spyOn(console, k).mockImplementation(() => {})
  );
  extract.mockReset();
  extract.mockImplementation(async (req) => {
    requests.push(req);
    // Read every part as the real client would.
    for (const p of [req.backup, req.keyFile, req.waDb, req.media])
      if (p) await new Response(await p.open()).arrayBuffer();
    if (outcome) return outcome;
    const dir = mkdtempSync(join(tmpdir(), 'wa-history-run-test-'));
    dirs.push(dir);
    const zipPath = join(dir, 'extract.zip');
    writeFileSync(zipPath, buildZip(zipEntries));
    return { ok: true, dir, zipPath };
  });
});
afterEach(() => {
  for (const l of logs) l.mockRestore();
});

describe('runImport', () => {
  it('imports, counts and finishes done with the chat sha', async () => {
    const chat = chatJson([msg('m1'), msg('m2', { from_me: true })]);
    setZip(chat);
    const m = makeAdmin();
    const res = await run(m);
    const counts = {
      message_count: 2,
      inserted_count: 1,
      duplicate_count: 1,
      media_count: 0,
      media_missing_count: 0,
      chat_name: 'Customer',
    };
    expect(res).toEqual({ status: 'done', counts });
    expect(m.calls.find((c) => c[0] === 'list')).toEqual([
      'list',
      'wa-history-staging',
      PREFIX,
      { limit: 100 },
      { signal: expect.any(AbortSignal) },
    ]);
    expect(requests[0]).toMatchObject({
      source: 'android_crypt15',
      phone: PHONE,
      key: KEY,
      keyFile: null,
      waDb: null,
    });
    expect(requests[0].backup.size).toBe(11);
    expect(requests[0].media?.size).toBe(4);
    expect(m.calls.filter((c) => c[0] === 'download')).toEqual([
      ['download', 'wa-history-staging', `${PREFIX}/backup`],
      ['download', 'wa-history-staging', `${PREFIX}/media`],
    ]);
    expect(adds(m)).toHaveLength(1);
    expect(adds(m)[0][1]).toMatchObject({ p_import: IMPORT });
    expect(addedRows(m).map((r) => r.wa_key_id)).toEqual(['m1', 'm2']);
    expect(finishes(m)).toEqual([
      [
        'wa_history_import_finish',
        {
          p_import: IMPORT,
          p_status: 'done',
          p_error: null,
          p_counts: counts,
          p_sha256: createHash('sha256').update(chat).digest('hex'),
        },
      ],
    ]);
    expectCleanedUp(m);
  });

  it('inserts 1,200 rows in three calls and sums them', async () => {
    setZip(chatJson(Array.from({ length: 1200 }, (_, i) => msg(`m${i}`))));
    const m = makeAdmin();
    const res = await run(m);
    expect(
      adds(m).map((c) => (c[1] as { p_rows: unknown[] }).p_rows.length)
    ).toEqual([500, 500, 200]);
    expect(res).toMatchObject({
      status: 'done',
      counts: { message_count: 1200, inserted_count: 1197, duplicate_count: 3 },
    });
  });

  it('splits a batch over 5 MB of JSON', async () => {
    // body and raw.data both carry it: ~2 MB of JSON per row.
    const big = 'x'.repeat(1024 * 1024);
    setZip(chatJson([1, 2, 3].map((i) => msg(`m${i}`, { data: big }))));
    const m = makeAdmin();
    expect((await run(m)).status).toBe('done');
    const sizes = adds(m).map(
      (c) => (c[1] as { p_rows: unknown[] }).p_rows.length
    );
    expect(sizes).toEqual([2, 1]);
    for (const c of adds(m))
      expect(
        JSON.stringify((c[1] as { p_rows: unknown }).p_rows).length
      ).toBeLessThanOrEqual(5 * 1024 * 1024);
  });

  it('uploads shared media once and treats already-exists as success', async () => {
    const media = { media: true, mime: 'image/jpeg', message_type: 1 };
    setZip(
      chatJson([
        msg('m1', { ...media, data: 'WhatsApp Images/IMG-1.JPG' }),
        msg('m2', { ...media, data: 'WhatsApp Images/IMG-1.JPG' }),
        msg('m3', { ...media, data: 'WhatsApp Images/IMG-2.jpg' }),
        msg('m4', { ...media, data: 'WhatsApp Images/copy.jpg' }),
      ]),
      [
        { name: 'media/WhatsApp Images/copy.jpg', data: 'one' },
        { name: 'media/WhatsApp Images/IMG-1.JPG', data: 'one' },
        { name: 'media/WhatsApp Images/IMG-2.jpg', data: 'two' },
      ]
    );
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const folder = `account-${ACCOUNT}/wa-history/${CONTACT}`;
    const m = makeAdmin({
      upload: (path) =>
        path.includes(sha('two'))
          ? {
              data: null,
              error: {
                message: 'The resource already exists',
                statusCode: '409',
              },
            }
          : { data: { path }, error: null },
    });
    const res = await run(m);
    expect(res).toMatchObject({ status: 'done', counts: { media_count: 4 } });
    expect(m.uploads.map((u) => [u.bucket, u.path, u.body])).toEqual([
      ['wa-history-media', `${folder}/${sha('one')}.jpg`, 'one'],
      ['wa-history-media', `${folder}/${sha('two')}.jpg`, 'two'],
    ]);
    expect(m.uploads[0].opts).toMatchObject({
      upsert: false,
      contentType: 'image/jpeg',
    });
    const rows = addedRows(m);
    expect(rows[0]).toMatchObject({
      media_path: `${folder}/${sha('one')}.jpg`,
      media_size: 3,
      media_sha256: sha('one'),
      media_mime: 'image/jpeg',
      media_missing: false,
    });
    expect(rows[1].media_path).toBe(rows[0].media_path);
    expect(rows[2].media_path).toBe(`${folder}/${sha('two')}.jpg`);
    expect(rows[3].media_path).toBe(rows[0].media_path);
  });

  it('skips one media file that fails to upload and finishes', async () => {
    const media = { media: true, mime: 'image/jpeg', message_type: 1 };
    setZip(
      chatJson([
        msg('m1', { ...media, data: 'a.jpg' }),
        msg('m2', { ...media, data: 'bad.jpg' }),
        msg('m3', { ...media, data: 'c.jpg' }),
        msg('m4', { ...media, data: 'bad.jpg' }),
      ]),
      [
        { name: 'media/a.jpg', data: 'a' },
        { name: 'media/bad.jpg', data: 'bad' },
        { name: 'media/c.jpg', data: 'c' },
      ]
    );
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const folder = `account-${ACCOUNT}/wa-history/${CONTACT}`;
    const m = makeAdmin({
      upload: (path) =>
        path.includes(sha('bad'))
          ? { data: null, error: { message: 'boom', status: 500 } }
          : { data: { path }, error: null },
    });
    const res = await run(m);
    expect(res).toMatchObject({
      status: 'done',
      counts: { media_count: 2, media_missing_count: 2 },
    });
    // The failed entry is tried once, not again for m4.
    expect(m.attempts).toEqual([
      `${folder}/${sha('a')}.jpg`,
      `${folder}/${sha('bad')}.jpg`,
      `${folder}/${sha('c')}.jpg`,
    ]);
    const rows = addedRows(m);
    expect(rows.map((r) => r.media_path)).toEqual([
      `${folder}/${sha('a')}.jpg`,
      null,
      `${folder}/${sha('c')}.jpg`,
      null,
    ]);
    for (const r of [rows[1], rows[3]])
      expect(r).toMatchObject({
        media_missing: true,
        media_size: null,
        media_sha256: null,
      });
    expect(rows[2]).toMatchObject({ media_missing: false, media_size: 1 });
    // The count is logged; never a path, a name or a hash.
    const logged = JSON.stringify(logs.flatMap((l) => l.mock.calls));
    expect(logged).toContain('upload_failed=1');
    expect(logged).not.toContain('bad.jpg');
    expect(logged).not.toContain(sha('bad'));
  });

  it('skips a thrown upload too', async () => {
    setZip(
      chatJson([msg('m1', { media: true, mime: 'image/jpeg', data: 'a.jpg' })]),
      [{ name: 'media/a.jpg', data: 'a' }]
    );
    const m = makeAdmin({
      upload: () => {
        throw new Error('socket hang up');
      },
    });
    expect(await run(m)).toMatchObject({
      status: 'done',
      counts: { media_count: 0, media_missing_count: 1 },
    });
    expect(addedRows(m)[0]).toMatchObject({
      media_path: null,
      media_missing: true,
    });
  });

  /** n media messages, each its own entry `f<i>.jpg` with bytes `b<i>`. */
  function manyMedia(n: number) {
    const ids = Array.from({ length: n }, (_, i) => i);
    setZip(
      chatJson(
        ids.map((i) =>
          msg(`m${i}`, { media: true, mime: 'image/jpeg', data: `f${i}.jpg` })
        )
      ),
      ids.map((i) => ({ name: `media/f${i}.jpg`, data: `b${i}` }))
    );
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    return (ok: number[]) =>
      makeAdmin({
        upload: (path) =>
          ok.some((i) => path.includes(sha(`b${i}`)))
            ? { data: { path }, error: null }
            : { data: null, error: { message: 'down', status: 503 } },
      });
  }

  it('fails with storage_upload_failed after five failures in a row', async () => {
    const m = manyMedia(6)([]);
    expect(await run(m)).toEqual({
      status: 'failed',
      code: 'storage_upload_failed',
    });
    expect(m.attempts).toHaveLength(5);
    expect(adds(m)).toHaveLength(0);
    expectCleanedUp(m);
  });

  it('a success resets the count of failures in a row', async () => {
    // Four fail, one succeeds, four more fail: never five in a row.
    const m = manyMedia(9)([4]);
    expect(await run(m)).toMatchObject({
      status: 'done',
      counts: { media_count: 1, media_missing_count: 8 },
    });
    expect(m.attempts).toHaveLength(9);
    expect(JSON.stringify(logs.flatMap((l) => l.mock.calls))).toContain(
      'upload_failed=8'
    );
  });

  it.each([
    ['text/html', 'application/octet-stream'],
    ['image/svg+xml', 'application/octet-stream'],
    ['image/png; charset=x', 'image/png'],
    ['IMAGE/JPEG', 'image/jpeg'],
    ['image/png, text/html', 'application/octet-stream'],
    [null, 'application/octet-stream'],
  ])('stores media claimed as %s as %s', async (mime, stored) => {
    setZip(chatJson([msg('m1', { media: true, mime, data: 'a.bin' })]), [
      { name: 'media/a.bin', data: 'a' },
    ]);
    const m = makeAdmin();
    expect((await run(m)).status).toBe('done');
    expect(m.uploads.map((u) => u.opts)).toEqual([
      { upsert: false, contentType: stored },
    ]);
    // The row keeps what the backup said.
    expect(addedRows(m)[0].media_mime).toBe(mime);
  });

  it('marks a media entry absent from the zip as missing', async () => {
    setZip(
      chatJson([
        msg('m1', { media: true, mime: 'image/jpeg', data: 'gone.jpg' }),
      ])
    );
    const m = makeAdmin();
    const res = await run(m);
    expect(res).toMatchObject({
      status: 'done',
      counts: { media_count: 0, media_missing_count: 1 },
    });
    expect(m.uploads).toEqual([]);
    expect(addedRows(m)[0]).toMatchObject({
      media_path: null,
      media_missing: true,
    });
  });

  it('stores the thumbnail and sets thumb_path, jpeg only by its bytes', async () => {
    const jpeg = '\xff\xd8\xffthumb';
    const video = { media: true, mime: 'video/mp4', message_type: 3 };
    setZip(
      chatJson([
        msg('m1', { ...video, data: 'v1.mp4', thumb: 'thumbnails/t1.jpg' }),
        msg('m2', { ...video, data: 'v2.mp4', thumb: 'thumbnails/t2.png' }),
      ]),
      [
        { name: 'media/v1.mp4', data: 'vid1' },
        { name: 'media/v2.mp4', data: 'vid2' },
        { name: 'media/thumbnails/t1.jpg', data: Buffer.from(jpeg, 'latin1') },
        { name: 'media/thumbnails/t2.png', data: 'notjpeg' },
      ]
    );
    const sha = (s: string | Buffer) =>
      createHash('sha256').update(s).digest('hex');
    const folder = `account-${ACCOUNT}/wa-history/${CONTACT}`;
    const t1 = `${folder}/${sha(Buffer.from(jpeg, 'latin1'))}.jpg`;
    const t2 = `${folder}/${sha('notjpeg')}.png`;
    const m = makeAdmin();
    const res = await run(m);
    expect(res).toMatchObject({
      status: 'done',
      counts: { media_count: 2, media_missing_count: 0 },
    });
    const thumbs = m.uploads.filter((u) => u.path === t1 || u.path === t2);
    expect(thumbs.map((u) => [u.bucket, u.path, u.opts])).toEqual([
      ['wa-history-media', t1, { upsert: false, contentType: 'image/jpeg' }],
      [
        'wa-history-media',
        t2,
        { upsert: false, contentType: 'application/octet-stream' },
      ],
    ]);
    const rows = addedRows(m);
    expect(rows[0]).toMatchObject({
      thumb_path: t1,
      media_path: `${folder}/${sha('vid1')}.mp4`,
      media_missing: false,
      raw: { thumb: 'thumbnails/t1.jpg' },
    });
    expect(rows[1]).toMatchObject({ thumb_path: t2, media_missing: false });
  });

  it('treats a thumbnail absent from the zip as no thumbnail, not missing media', async () => {
    setZip(
      chatJson([
        msg('m1', {
          media: true,
          mime: 'image/jpeg',
          data: 'a.jpg',
          thumb: 'thumbnails/gone.jpg',
        }),
      ]),
      [{ name: 'media/a.jpg', data: 'a' }]
    );
    const m = makeAdmin();
    const res = await run(m);
    expect(res).toMatchObject({
      status: 'done',
      counts: { media_count: 1, media_missing_count: 0 },
    });
    expect(m.uploads).toHaveLength(1);
    expect(addedRows(m)[0]).toMatchObject({
      thumb_path: null,
      media_missing: false,
    });
  });

  it('leaves thumb_path null when the thumbnail fails to upload', async () => {
    setZip(
      chatJson([
        msg('m1', {
          media: true,
          mime: 'video/mp4',
          message_type: 3,
          data: 'v.mp4',
          thumb: 'thumbnails/t.jpg',
        }),
      ]),
      [
        { name: 'media/v.mp4', data: 'vid' },
        { name: 'media/thumbnails/t.jpg', data: 'thumb' },
      ]
    );
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    const folder = `account-${ACCOUNT}/wa-history/${CONTACT}`;
    const m = makeAdmin({
      upload: (path) =>
        path.includes(sha('thumb'))
          ? { data: null, error: { message: 'boom', status: 500 } }
          : { data: { path }, error: null },
    });
    expect(await run(m)).toMatchObject({
      status: 'done',
      counts: { media_count: 1, media_missing_count: 0 },
    });
    expect(addedRows(m)[0]).toMatchObject({
      thumb_path: null,
      media_path: `${folder}/${sha('vid')}.mp4`,
      media_size: 3,
      media_sha256: sha('vid'),
      media_missing: false,
    });
  });

  it('stores a contact card .vcf like any other media', async () => {
    // As upstream writes it (android_handler.py _process_vcard_row) after
    // the worker strips the media root.
    const data =
      'This media include the following vCard file(s):<br>' +
      '<a href="vCards/42/JohnSmith.vcf">John Smith</a>';
    setZip(
      chatJson([
        msg('m1', {
          media: true,
          meta: true,
          mime: 'text/x-vcard',
          message_type: 4,
          data,
        }),
      ]),
      [{ name: 'media/vCards/42/JohnSmith.vcf', data: 'BEGIN:VCARD' }]
    );
    const sha = createHash('sha256').update('BEGIN:VCARD').digest('hex');
    const path = `account-${ACCOUNT}/wa-history/${CONTACT}/${sha}.vcf`;
    const m = makeAdmin();
    const res = await run(m);
    expect(res).toMatchObject({
      status: 'done',
      counts: { media_count: 1, media_missing_count: 0 },
    });
    expect(m.uploads.map((u) => [u.bucket, u.path, u.body])).toEqual([
      ['wa-history-media', path, 'BEGIN:VCARD'],
    ]);
    // text/x-vcard is not on safeStoredMime's list: stored as a download.
    expect(m.uploads[0].opts).toMatchObject({
      contentType: 'application/octet-stream',
    });
    expect(addedRows(m)[0]).toMatchObject({
      kind: 'contact',
      media_path: path,
      media_name: 'JohnSmith.vcf',
      media_missing: false,
      raw: { data },
    });
  });

  it('sends one key id with both from_me values as two rows', async () => {
    setZip(
      chatJson([
        msg('1', { key_id: 'SAME', from_me: false }),
        msg('2', { key_id: 'SAME', from_me: true }),
        // merge_lid_chats' rename of a LID message whose id was taken.
        msg('lid:1', { key_id: 'SAME', from_me: false }),
      ])
    );
    const m = makeAdmin();
    await run(m);
    expect(addedRows(m).map((r) => [r.wa_key_id, r.from_me, r.body])).toEqual([
      ['SAME', false, 'hello 1'],
      ['SAME', true, 'hello 2'],
      ['lid:SAME', false, 'hello lid:1'],
    ]);
  });

  it('stores calls as system rows with raw intact', async () => {
    const call = {
      key_id: 'CALLID1',
      from_me: false,
      timestamp: 1_700_000_100,
      data: 'A voice call from Customer was missed.',
      sender: 'Customer',
      media: false,
      extra: { nested: [1, 2] },
    };
    setZip(chatJson([msg('m1')]), [
      { name: 'calls.json', data: JSON.stringify([call]) },
    ]);
    const m = makeAdmin();
    const res = await run(m);
    expect(res).toMatchObject({ status: 'done', counts: { message_count: 2 } });
    const rows = addedRows(m);
    expect(rows[1]).toMatchObject({
      wa_key_id: 'call:CALLID1',
      kind: 'system',
      from_me: false,
      sent_at: new Date(1_700_000_100_000).toISOString(),
      body: 'Voice call (missed)',
    });
    expect(rows[1].raw).toEqual(call);
  });

  it('cleans up after an extractor failure', async () => {
    outcome = { ok: false, code: 'bad_key' };
    const m = makeAdmin();
    expect(await run(m)).toEqual({ status: 'failed', code: 'bad_key' });
    expect(finishes(m)[0][1]).toMatchObject({
      p_status: 'failed',
      p_error: 'bad_key',
    });
    expectCleanedUp(m);
  });

  it('removes all four staged paths even when listing fails', async () => {
    const m = makeAdmin({
      list: () => ({ data: null, error: { message: 'x' } }),
    });
    expect(await run(m)).toEqual({
      status: 'failed',
      code: 'staging_download_failed',
    });
    expect(extract).not.toHaveBeenCalled();
    expectCleanedUp(m);
  });

  it('needs a staged backup', async () => {
    const m = makeAdmin({
      list: () => ({
        data: [{ name: 'media', metadata: { size: 4 } }],
        error: null,
      }),
    });
    expect(await run(m)).toEqual({
      status: 'failed',
      code: 'staging_download_failed',
    });
    expectCleanedUp(m);
  });

  it('cleans up after a parse failure', async () => {
    setZip('not json');
    const m = makeAdmin();
    expect(await run(m)).toEqual({ status: 'failed', code: 'bad_chat_json' });
    expect(dirs).toHaveLength(1);
    expectCleanedUp(m);
  });

  it('finishes failed with foreign_jid for another jid', async () => {
    setZip(chatJson([msg('m1')], '971500000002@s.whatsapp.net'));
    const m = makeAdmin();
    expect(await run(m)).toEqual({ status: 'failed', code: 'foreign_jid' });
    expect(finishes(m)[0][1]).toMatchObject({
      p_status: 'failed',
      p_error: 'foreign_jid',
    });
    expect(adds(m)).toHaveLength(0);
    expectCleanedUp(m);
  });

  it('fails with insert_failed when a batch is refused', async () => {
    const m = makeAdmin({
      add: () => ({ data: null, error: { code: 'ZWH03' } }),
    });
    expect(await run(m)).toEqual({ status: 'failed', code: 'insert_failed' });
    expectCleanedUp(m);
  });

  it('cleans up and resolves when finish throws', async () => {
    const m = makeAdmin({
      finish: () => {
        throw new Error('db down');
      },
    });
    const res = await run(m);
    expect(res).toEqual({ status: 'failed', code: 'internal' });
    expect(
      finishes(m).map((c) => (c[1] as { p_status: string }).p_status)
    ).toEqual(['done', 'failed']);
    expect(dirs).toHaveLength(1);
    expectCleanedUp(m);
  });

  it('never rejects, even when the extractor or storage throws', async () => {
    extract.mockRejectedValueOnce(new Error('unexpected'));
    const m = makeAdmin();
    await expect(run(m)).resolves.toEqual({
      status: 'failed',
      code: 'internal',
    });
    const broken = {
      rpc: () => {
        throw new Error('x');
      },
      storage: {
        from: () => {
          throw new Error('y');
        },
      },
    } as unknown as WaHistoryAdmin;
    await expect(
      runImport({
        admin: broken,
        accountId: ACCOUNT,
        contactId: CONTACT,
        importId: IMPORT,
        source: 'android_plain',
        phoneDigits: PHONE,
        key: null,
        config: { url: 'http://x', token: 't' },
      })
    ).resolves.toEqual({ status: 'failed', code: 'internal' });
  });

  it('keeps the key out of every rpc, storage call, log and result', async () => {
    const results: unknown[] = [];
    const seen: unknown[] = [];
    for (const setup of [
      () => setZip(chatJson([msg('m1')]), [{ name: 'calls.json', data: '[]' }]),
      () => setZip('not json'),
      () => {
        outcome = { ok: false, code: 'bad_key' };
      },
    ]) {
      outcome = null;
      setup();
      const m = makeAdmin();
      results.push(await run(m));
      seen.push(m.calls);
    }
    const logged = logs.flatMap((l) => l.mock.calls);
    expect(logged.length).toBeGreaterThan(0);
    const text = JSON.stringify([results, seen, logged]);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(PHONE);
    // The key went to the extractor, and only there.
    expect(requests.map((r) => r.key)).toEqual([KEY, KEY, KEY]);
  });
});

describe('runImport: one at a time, heartbeat, deadlines', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const beats = (m: Mock) =>
    m.rpc.mock.calls.filter((c) => c[0] === 'wa_history_import_heartbeat');
  /** The next extractor call waits until `release` is called. */
  function holdExtractor() {
    let release!: (o: ExtractOutcome) => void;
    const held = new Promise<ExtractOutcome>((r) => (release = r));
    extract.mockImplementationOnce(async (req) => {
      requests.push(req);
      return held;
    });
    return (o: ExtractOutcome = { ok: false, code: 'bad_key' }) => release(o);
  }

  it('ends a second run busy without the extractor, then accepts a third', async () => {
    const release = holdExtractor();
    const m1 = makeAdmin();
    const first = run(m1);
    await vi.waitFor(() => expect(extract).toHaveBeenCalledTimes(1));
    const m2 = makeAdmin();
    expect(await run(m2)).toEqual({ status: 'failed', code: 'busy' });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(m2.calls.filter((c) => c[0] !== 'rpc' && c[0] !== 'remove')).toEqual(
      []
    );
    expect(beats(m2)).toEqual([]);
    expect(finishes(m2).map((c) => c[1])).toEqual([
      expect.objectContaining({ p_status: 'failed', p_error: 'busy' }),
    ]);
    release();
    expect(await first).toEqual({ status: 'failed', code: 'bad_key' });
    expect((await run(makeAdmin())).status).toBe('done');
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it('releases the guard when the run throws', async () => {
    extract.mockRejectedValueOnce(new Error('unexpected'));
    expect(await run(makeAdmin())).toEqual({
      status: 'failed',
      code: 'internal',
    });
    expect((await run(makeAdmin())).status).toBe('done');
  });

  it('beats at start and every minute, never after the run ends', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const release = holdExtractor();
    let refused = 0;
    const m = makeAdmin({
      beat: () => {
        refused++;
        return Promise.reject(new Error('down'));
      },
    });
    const p = run(m);
    await vi.waitFor(() => expect(extract).toHaveBeenCalledTimes(1));
    expect(beats(m)).toEqual([
      ['wa_history_import_heartbeat', { p_import: IMPORT }],
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(beats(m)).toHaveLength(2);
    release();
    // A refused beat does not fail the run.
    expect(await p).toEqual({ status: 'failed', code: 'bad_key' });
    expect(refused).toBe(2);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(beats(m)).toHaveLength(2);
  });

  it('ends the run timeout when an RPC never settles', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    let reached!: () => void;
    const hit = new Promise<void>((r) => (reached = r));
    const m = makeAdmin({
      add: () => {
        reached();
        return new Promise(() => {});
      },
    });
    const p = run(m);
    await hit;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await p).toEqual({ status: 'failed', code: 'timeout' });
    expect(finishes(m).map((c) => c[1])).toEqual([
      expect.objectContaining({ p_status: 'failed', p_error: 'timeout' }),
    ]);
    expectCleanedUp(m);
  });

  /**
   * The next extractor call: `called` once it is made (no fake time
   * passes, unlike `vi.waitFor`), its signal, held until `release`.
   */
  function holdExtractorSignal(answer: () => ExtractOutcome) {
    const seen: { signal?: AbortSignal } = {};
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const called = new Promise<void>((r) => (reached = r));
    extract.mockImplementationOnce(async (req, opts) => {
      requests.push(req);
      seen.signal = opts.signal;
      reached();
      await held;
      return answer();
    });
    return { seen, release, called };
  }
  /** Like the default extractor: the zip in a fresh temp dir. */
  function zipOutcome(): ExtractOutcome {
    const dir = mkdtempSync(join(tmpdir(), 'wa-history-run-test-'));
    dirs.push(dir);
    const zipPath = join(dir, 'extract.zip');
    writeFileSync(zipPath, buildZip(zipEntries));
    return { ok: true, dir, zipPath };
  }

  it('stops stale once a beat says the import ended: no upload or insert after, everything released', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const media = { media: true, mime: 'image/jpeg' };
    setZip(
      chatJson([
        msg('m1', { ...media, data: 'a.jpg' }),
        msg('m2', { ...media, data: 'b.jpg' }),
      ]),
      [
        { name: 'media/a.jpg', data: 'a' },
        { name: 'media/b.jpg', data: 'b' },
      ]
    );
    let running = true;
    let reached!: () => void;
    const hit = new Promise<void>((r) => (reached = r));
    const m = makeAdmin({
      beat: () => ({ data: running, error: null }),
      // The first upload is slow (it hangs to its deadline), the rest fine.
      upload: () => {
        if (m.attempts.length !== 1) return { data: {}, error: null };
        reached();
        return HANG;
      },
    });
    const p = run(m);
    await hit;
    running = false;
    // The beat at 60 s answers false; the slow upload ends at 120 s.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await p).toEqual({ status: 'failed', code: 'stale' });
    expect(m.attempts).toHaveLength(1);
    expect(m.uploads).toEqual([]);
    expect(adds(m)).toEqual([]);
    expect(finishes(m).map((c) => c[1])).toEqual([
      expect.objectContaining({ p_status: 'failed', p_error: 'stale' }),
    ]);
    expectCleanedUp(m);
    expect((await run(makeAdmin())).status).toBe('done');
  });

  it('aborts the extractor call in flight on a stop, and removes the dir it returns', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const { seen, release, called } = holdExtractorSignal(zipOutcome);
    let running = true;
    const m = makeAdmin({ beat: () => ({ data: running, error: null }) });
    const p = run(m);
    await called;
    // true, then null (an older function): still running.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.signal?.aborted).toBe(false);
    running = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.signal?.aborted).toBe(true);
    release();
    expect(await p).toEqual({ status: 'failed', code: 'stale' });
    expect(adds(m)).toEqual([]);
    expect(m.attempts).toEqual([]);
    expect(m.removed).toEqual([
      { bucket: 'wa-history-staging', paths: STAGED },
    ]);
    expect(dirs).toHaveLength(1);
    expect(existsSync(dirs[0])).toBe(false);
    expect((await run(makeAdmin())).status).toBe('done');
  });

  it('ends timeout after RUN_MAX_MS, beats answering null meanwhile', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    // The abort surfaces from the extractor as its own code.
    const { seen, release, called } = holdExtractorSignal(() => ({
      ok: false,
      code: 'unreachable',
    }));
    const m = makeAdmin();
    const p = run(m);
    await called;
    await vi.advanceTimersByTimeAsync(RUN_MAX_MS - 1);
    expect(seen.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.signal?.aborted).toBe(true);
    release();
    expect(await p).toEqual({ status: 'failed', code: 'timeout' });
    expect(finishes(m).map((c) => c[1])).toEqual([
      expect.objectContaining({ p_status: 'failed', p_error: 'timeout' }),
    ]);
    expect(m.removed).toEqual([
      { bucket: 'wa-history-staging', paths: STAGED },
    ]);
    expect((await run(makeAdmin())).status).toBe('done');
  });

  it('skips a media upload that never settles and finishes', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    setZip(
      chatJson([msg('m1', { media: true, mime: 'image/jpeg', data: 'a.jpg' })]),
      [{ name: 'media/a.jpg', data: 'a' }]
    );
    let reached!: () => void;
    const hit = new Promise<void>((r) => (reached = r));
    const m = makeAdmin({
      upload: () => {
        reached();
        return HANG;
      },
    });
    const p = run(m);
    await hit;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await p).toMatchObject({
      status: 'done',
      counts: { media_count: 0, media_missing_count: 1 },
    });
    expect(addedRows(m)[0]).toMatchObject({
      media_path: null,
      media_missing: true,
    });
  });
});

describe('batchRows', () => {
  it('lets a single oversized row go alone', () => {
    const row = { raw: { d: 'x'.repeat(100) } } as never;
    expect(batchRows([row, row, row], 500, 50).map((b) => b.length)).toEqual([
      1, 1, 1,
    ]);
  });
});
