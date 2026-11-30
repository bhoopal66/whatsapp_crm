import { createHash } from 'node:crypto';

import { PDFDocument } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readDocument, readDocumentBytes } from './bytes';
import {
  attachCustomerDocument,
  classifyAndCheck,
  uploadStaffFile,
} from './intake-file';
import {
  CaseFilesRefusedError,
  CaseFilesStore,
  CaseFilesStoreError,
} from './store';
import { fakeAdmin, fakeStorage, ok, refuse } from './test-fakes';

const CASE = 'c0000000-0000-4000-8000-000000000001';
const FILE = 'f0000000-0000-4000-8000-000000000001';
const DOC = 'd0000000-0000-4000-8000-000000000001';
const ACTOR = 'a0000000-0000-4000-8000-000000000001';
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const clock = () => new Date('2026-11-10T08:00:00Z');

async function pdfBytes() {
  const d = await PDFDocument.create();
  d.addPage();
  return new Uint8Array(await d.save());
}

const fileRow = {
  id: FILE,
  case_id: CASE,
  customer_document_id: DOC,
  doc_key: 'passport',
  version: 1,
  status: 'passed',
  classify_seq: 1,
  checks: [],
  pages: 1,
  expires_on: null,
  renamed_name: 'x.pdf',
  registered_at: '2026-11-10T08:00:00Z',
  customer_documents: {
    original_name: 'p.pdf',
    mime: 'application/pdf',
    size_bytes: 10,
    source: 'chat',
  },
};
const docRow = (over: Record<string, unknown> = {}) => ({
  id: DOC,
  account_id: ACCOUNT,
  contact_id: 'k1',
  source: 'chat',
  kind: 'document',
  mime: 'application/pdf',
  original_name: 'p.pdf',
  media_url:
    'https://crm.example/supabase/storage/v1/object/public/chat-media/account-11111111-1111-4111-8111-111111111111/inbound/p.pdf',
  storage_bucket: null,
  storage_path: null,
  sha256: null,
  size_bytes: 10,
  status: 'filed',
  ...over,
});
const specRow = {
  doc_key: 'passport',
  position: 1,
  name_pattern: '{{doc}}',
  required: true,
  max_mb: 10,
  allowed_mime: ['application/pdf'],
  min_valid_days: null,
  merged: false,
  from_spec: true,
};
const cls = ok([{ classify_seq: 7, version: 1, renamed_name: 'passport.pdf' }]);

beforeEach(() => {
  vi.stubEnv('SUPABASE_INTERNAL_URL', 'http://localhost:8000/');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'svc-key');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('store hint mapping', () => {
  it('maps a known hint to CaseFilesRefusedError and keeps SQLSTATE otherwise', async () => {
    const s1 = new CaseFilesStore(
      fakeAdmin({ case_file_ready: refuse('CASE_NOT_FOUND') }).admin
    );
    await expect(s1.fileReady(CASE)).rejects.toMatchObject({
      name: 'CaseFilesRefusedError',
      reason: 'CASE_NOT_FOUND',
    });
    const s2 = new CaseFilesStore(
      fakeAdmin({ case_file_ready: refuse('SOMETHING_ELSE', '40P01') }).admin
    );
    const err = await s2.fileReady(CASE).catch((e) => e);
    expect(err).toBeInstanceOf(CaseFilesStoreError);
    expect(err.code).toBe('40P01');
  });
});

describe('readDocumentBytes', () => {
  it('reads a prefixed public chat-media URL from the internal base', async () => {
    const f = vi.fn<typeof fetch>(
      async () => new Response(new Uint8Array([1, 2, 3]))
    );
    const out = await readDocumentBytes(
      {
        accountId: ACCOUNT,
        mediaUrl: docRow().media_url,
        storageBucket: null,
        storagePath: null,
      },
      {
        storage: fakeStorage({}).storage,
        fetch: f as unknown as typeof fetch,
      }
    );
    expect(Array.from(out!)).toEqual([1, 2, 3]);
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe(
      'http://localhost:8000/storage/v1/object/authenticated/chat-media/account-11111111-1111-4111-8111-111111111111/inbound/p.pdf'
    );
    expect(new Headers(f.mock.calls[0][1]?.headers).get('authorization')).toBe(
      'Bearer svc-key'
    );
  });
  it('reads while the bucket is private (object/public answers 400)', async () => {
    const f = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('/object/public/')
        ? new Response('Bucket not found', { status: 400 })
        : new Response(new Uint8Array([7]))
    );
    const out = await readDocumentBytes(
      {
        accountId: ACCOUNT,
        mediaUrl: docRow().media_url,
        storageBucket: null,
        storagePath: null,
      },
      {
        storage: fakeStorage({}).storage,
        fetch: f as unknown as typeof fetch,
      }
    );
    expect(Array.from(out!)).toEqual([7]);
  });
  it.each([
    ['another account', `account-${OTHER}/inbound/p.pdf`],
    ['no account folder', 'a/p.pdf'],
    ['a path that walks', `account-${ACCOUNT}/%2e%2e/p.pdf`],
  ])('never reads an object of %s', async (_label, path) => {
    const f = vi.fn();
    const read = await readDocument(
      {
        accountId: ACCOUNT,
        mediaUrl: `https://crm.example/storage/v1/object/public/chat-media/${path}`,
        storageBucket: null,
        storagePath: null,
      },
      { storage: fakeStorage({}).storage, fetch: f as unknown as typeof fetch }
    );
    expect(read).toEqual({ kind: 'unreadable' });
    expect(f).not.toHaveBeenCalled();
  });
  it('never reads an object of flow-media', async () => {
    const f = vi.fn();
    const read = await readDocument(
      {
        accountId: ACCOUNT,
        mediaUrl: docRow().media_url.replace('chat-media', 'flow-media'),
        storageBucket: null,
        storagePath: null,
      },
      { storage: fakeStorage({}).storage, fetch: f as unknown as typeof fetch }
    );
    expect(read).toEqual({ kind: 'unreadable' });
    expect(f).not.toHaveBeenCalled();
  });
  it('reads a case-files storage pair through the storage client', async () => {
    const st = fakeStorage({
      objects: { 'case-files/cases/x.pdf': new Uint8Array([9]) },
    });
    const out = await readDocumentBytes(
      {
        accountId: ACCOUNT,
        mediaUrl: null,
        storageBucket: 'case-files',
        storagePath: 'cases/x.pdf',
      },
      { storage: st.storage }
    );
    expect(Array.from(out!)).toEqual([9]);
  });
  it('bytes that do not hash to the recorded sha256 are a mismatch, logged by id only', async () => {
    const st = fakeStorage({
      objects: { 'case-files/cases/x.pdf': new Uint8Array([9]) },
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const doc = {
      id: 'doc-7',
      accountId: ACCOUNT,
      mediaUrl: null,
      storageBucket: 'case-files',
      storagePath: 'cases/x.pdf',
    };
    const good = createHash('sha256')
      .update(new Uint8Array([9]))
      .digest('hex');
    expect(
      await readDocument({ ...doc, sha256: good }, { storage: st.storage })
    ).toEqual({ kind: 'bytes', bytes: new Uint8Array([9]) });
    expect(err).not.toHaveBeenCalled();

    const tampered = { ...doc, sha256: 'a'.repeat(64) };
    expect(await readDocument(tampered, { storage: st.storage })).toEqual({
      kind: 'mismatch',
    });
    expect(
      await readDocumentBytes(tampered, { storage: st.storage })
    ).toBeNull();
    expect(err).toHaveBeenCalledWith(
      '[case-files] sha256 mismatch on read: doc-7'
    );
    err.mockRestore();
  });
  it('never fetches an arbitrary URL', async () => {
    const f = vi.fn();
    const out = await readDocumentBytes(
      {
        accountId: ACCOUNT,
        mediaUrl: 'https://evil.example/file.pdf',
        storageBucket: null,
        storagePath: null,
      },
      {
        storage: fakeStorage({}).storage,
        fetch: f as unknown as typeof fetch,
      }
    );
    expect(out).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });
});

describe('readDocument', () => {
  const chat = {
    accountId: ACCOUNT,
    mediaUrl:
      'https://crm.example/supabase/storage/v1/object/public/chat-media/account-11111111-1111-4111-8111-111111111111/p.pdf',
    storageBucket: null,
    storagePath: null,
  };
  const kept = {
    accountId: ACCOUNT,
    mediaUrl: null,
    storageBucket: 'case-files',
    storagePath: 'cases/c/x.pdf',
  };
  const viaFetch = (f: () => Promise<Response>) =>
    readDocument(chat, {
      storage: fakeStorage({}).storage,
      fetch: f as unknown as typeof fetch,
    });
  const viaStorage = (downloadError: unknown) =>
    readDocument(kept, { storage: fakeStorage({ downloadError }).storage });

  it.each([400, 403, 404])('HTTP %i is unreadable', async (status) => {
    expect(await viaFetch(async () => new Response('x', { status }))).toEqual({
      kind: 'unreadable',
    });
  });
  it.each([408, 429, 500, 502, 503])(
    'HTTP %i is unavailable',
    async (status) => {
      expect(await viaFetch(async () => new Response('x', { status }))).toEqual(
        { kind: 'unavailable' }
      );
    }
  );
  it('a timeout or a dead connection is unavailable', async () => {
    expect(
      await viaFetch(async () => {
        throw new DOMException('timed out', 'TimeoutError');
      })
    ).toEqual({ kind: 'unavailable' });
  });
  it.each([
    ['a missing object', { status: 400, statusCode: '404' }, 'unreadable'],
    ['a gateway error', { status: 502, statusCode: '502' }, 'unavailable'],
    ['a 5xx inside a 400', { status: 400, statusCode: '503' }, 'unavailable'],
    ['no answer at all', { message: 'fetch failed' }, 'unavailable'],
  ])('storage: %s', async (_n, error, kind) => {
    expect(await viaStorage(error)).toEqual({ kind });
  });
});

describe('uploadStaffFile', () => {
  const base = {
    actor: ACTOR,
    caseId: CASE,
    accountId: 'acc',
    contactId: 'k1',
  };
  const recordReply = ok([{ document_id: DOC, ref: 'r' }]);

  it.each([
    [
      'bad MIME',
      { bytes: new Uint8Array(10), mime: 'text/html', originalName: 'a' },
      {},
      'MIME_NOT_ALLOWED',
    ],
    [
      'content that is not the declared type',
      {
        bytes: new TextEncoder().encode('<html><script>x</script></html>'),
        mime: 'application/pdf',
        originalName: 'a.pdf',
      },
      {},
      'MIME_NOT_ALLOWED',
    ],
    [
      'oversize',
      {
        bytes: new Uint8Array(10 * 1024 * 1024 + 1),
        mime: 'application/pdf',
        originalName: 'a',
      },
      {},
      'FILE_TOO_LARGE',
    ],
    [
      'bad expiresOn',
      { bytes: new Uint8Array(10), mime: 'application/pdf', originalName: 'a' },
      { expiresOn: '2026-02-30' },
      'VALIDATION_FAILED',
    ],
  ])('refuses %s with no write at all', async (_n, file, extra, reason) => {
    const fa = fakeAdmin({});
    const st = fakeStorage({});
    await expect(
      uploadStaffFile({
        ...base,
        ...extra,
        admin: fa.admin,
        file,
        deps: { storage: st.storage, clock },
      })
    ).rejects.toMatchObject({ reason });
    expect(st.uploads).toHaveLength(0);
    expect(fa.calls).toHaveLength(0);
  });

  it('refuses on the can-register check with zero storage writes', async () => {
    const fa = fakeAdmin({
      case_document_file_can_register: refuse('CASE_CLOSED'),
    });
    const st = fakeStorage({});
    const err = await uploadStaffFile({
      ...base,
      admin: fa.admin,
      file: {
        bytes: await pdfBytes(),
        mime: 'application/pdf',
        originalName: 'a.pdf',
      },
      deps: { storage: st.storage, clock },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CaseFilesRefusedError);
    expect(err.reason).toBe('CASE_CLOSED');
    expect(st.uploads).toHaveLength(0);
    expect(fa.rpcNames()).toEqual(['case_document_file_can_register']);
  });

  it('stores content-addressed with upsert false, records and registers', async () => {
    const bytes = await pdfBytes();
    const fa = fakeAdmin(
      {
        case_document_file_can_register: ok(true),
        customer_documents_record_internal: recordReply,
        case_document_file_register: ok(FILE),
      },
      { case_document_files: { [FILE]: fileRow } }
    );
    const st = fakeStorage({});
    const out = await uploadStaffFile({
      ...base,
      admin: fa.admin,
      file: {
        bytes,
        mime: 'Application/PDF; x=1',
        originalName: '../a\u0000.pdf',
      },
      deps: { storage: st.storage, clock },
    });
    expect(out.id).toBe(FILE);
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(bytes).digest('hex');
    expect(st.uploads).toEqual([
      {
        bucket: 'case-files',
        path: `cases/${CASE}/${sha}.pdf`,
        options: { contentType: 'application/pdf', upsert: false },
      },
    ]);
    const rec = fa.calls.find(
      (c) => c.fn === 'customer_documents_record_internal'
    )!.args;
    expect(rec).toMatchObject({
      p_source: 'staff_upload',
      p_kind: 'document',
      p_storage_path: `cases/${CASE}/${sha}.pdf`,
      p_uploaded_by: ACTOR,
      p_case_id: CASE,
      p_original_name: 'a.pdf',
    });
    expect(fa.rpcNames()).toEqual([
      'case_document_file_can_register',
      'customer_documents_record_internal',
      'case_document_file_register',
    ]);
  });

  it('treats an already-existing object as success', async () => {
    const fa = fakeAdmin(
      {
        case_document_file_can_register: ok(true),
        customer_documents_record_internal: recordReply,
        case_document_file_register: ok(FILE),
      },
      { case_document_files: { [FILE]: fileRow } }
    );
    const st = fakeStorage({
      uploadError: {
        statusCode: '409',
        error: 'Duplicate',
        message: 'The resource already exists',
      },
    });
    await expect(
      uploadStaffFile({
        ...base,
        admin: fa.admin,
        file: {
          bytes: await pdfBytes(),
          mime: 'application/pdf',
          originalName: 'a.pdf',
        },
        deps: { storage: st.storage, clock },
      })
    ).resolves.toMatchObject({ id: FILE });
  });
});

describe('attachCustomerDocument', () => {
  const tables = (doc = docRow()) => ({
    case_document_files: { [FILE]: fileRow },
    customer_documents: { [DOC]: doc },
  });

  it('registers, classifies and posts the checks under the classify_seq returned', async () => {
    const pdf = await pdfBytes();
    const fa = fakeAdmin(
      {
        case_document_file_register: ok(FILE),
        case_file_spec_rows: ok([specRow]),
        case_document_file_classify: cls,
        case_document_file_check_result: ok('passed'),
      },
      tables()
    );
    const f = vi.fn(async () => new Response(pdf));
    const out = await attachCustomerDocument({
      admin: fa.admin,
      actor: ACTOR,
      caseId: CASE,
      customerDocumentId: DOC,
      docKey: 'passport',
      deps: {
        storage: fakeStorage({}).storage,
        fetch: f as unknown as typeof fetch,
        clock,
      },
    });
    expect(out.id).toBe(FILE);
    expect(fa.rpcNames()).toEqual([
      'case_document_file_register',
      'case_file_spec_rows',
      'case_document_file_classify',
      'case_document_file_check_result',
    ]);
    const post = fa.calls.at(-1)!.args;
    expect(post).toMatchObject({
      p_file: FILE,
      p_doc_key: 'passport',
      p_classify_seq: 7,
      p_pages: 1,
    });
    expect((post.p_checks as { ok: boolean }[]).every((c) => c.ok)).toBe(true);
  });

  it('posts the failed readable check when the bytes cannot be read', async () => {
    const fa = fakeAdmin(
      {
        case_document_file_register: ok(FILE),
        case_file_spec_rows: ok([specRow]),
        case_document_file_classify: cls,
        case_document_file_check_result: ok('failed'),
      },
      tables()
    );
    const f = vi.fn(async () => new Response('nope', { status: 404 }));
    await attachCustomerDocument({
      admin: fa.admin,
      actor: ACTOR,
      caseId: CASE,
      customerDocumentId: DOC,
      docKey: 'passport',
      deps: {
        storage: fakeStorage({}).storage,
        fetch: f as unknown as typeof fetch,
        clock,
      },
    });
    expect(fa.calls.at(-1)!.args).toMatchObject({
      p_classify_seq: 7,
      p_pages: null,
      p_checks: [
        { name: 'readable', ok: false, detail: 'storage read failed' },
      ],
    });
  });

  it('a file nobody could look at classifies nothing and fails nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bytes = (await PDFDocument.create().then((d) => {
      d.addPage();
      return d.save();
    })) as Uint8Array<ArrayBuffer>;
    // No thread to read it in.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/nowhere');
    const fa = fakeAdmin(
      {
        case_document_file_register: ok(FILE),
        case_file_spec_rows: ok([specRow]),
      },
      tables()
    );
    try {
      await expect(
        attachCustomerDocument({
          admin: fa.admin,
          actor: ACTOR,
          caseId: CASE,
          customerDocumentId: DOC,
          docKey: 'passport',
          deps: {
            storage: fakeStorage({}).storage,
            fetch: (async () => new Response(bytes)) as typeof fetch,
            clock,
          },
        })
      ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
    } finally {
      cwd.mockRestore();
    }
  });

  it('a storage hiccup classifies nothing and fails nothing', async () => {
    const fa = fakeAdmin(
      {
        case_document_file_register: ok(FILE),
        case_file_spec_rows: ok([specRow]),
      },
      tables()
    );
    const f = vi.fn(async () => new Response('nope', { status: 503 }));
    await expect(
      attachCustomerDocument({
        admin: fa.admin,
        actor: ACTOR,
        caseId: CASE,
        customerDocumentId: DOC,
        docKey: 'passport',
        deps: {
          storage: fakeStorage({}).storage,
          fetch: f as unknown as typeof fetch,
          clock,
        },
      })
    ).rejects.toMatchObject({ reason: 'STORAGE_UNAVAILABLE' });
    expect(fa.rpcNames()).toEqual([
      'case_document_file_register',
      'case_file_spec_rows',
    ]);
  });

  it('retries a deadlocked check_result once', async () => {
    const pdf = await pdfBytes();
    const fa = fakeAdmin(
      {
        case_document_file_register: ok(FILE),
        case_file_spec_rows: ok([specRow]),
        case_document_file_classify: cls,
        case_document_file_check_result: [refuse('', '40P01'), ok('passed')],
      },
      tables()
    );
    const f = vi.fn(async () => new Response(pdf));
    await attachCustomerDocument({
      admin: fa.admin,
      actor: ACTOR,
      caseId: CASE,
      customerDocumentId: DOC,
      docKey: 'passport',
      deps: {
        storage: fakeStorage({}).storage,
        fetch: f as unknown as typeof fetch,
        clock,
      },
    });
    expect(
      fa.rpcNames().filter((n) => n === 'case_document_file_check_result')
    ).toHaveLength(2);
  });

  it('refuses an invalid expiresOn before any write', async () => {
    const fa = fakeAdmin({});
    await expect(
      attachCustomerDocument({
        admin: fa.admin,
        actor: ACTOR,
        caseId: CASE,
        customerDocumentId: DOC,
        docKey: 'passport',
        expiresOn: '2026-13-45',
        deps: { storage: fakeStorage({}).storage, clock },
      })
    ).rejects.toMatchObject({ reason: 'VALIDATION_FAILED' });
    expect(fa.calls).toHaveLength(0);
  });
});

describe('classifyAndCheck on a superseded file (270)', () => {
  const run = async (status: string, objects: Record<string, Uint8Array>) => {
    const f = fakeAdmin(
      {
        case_file_spec_rows: ok([specRow]),
        case_document_file_classify: cls,
        case_document_file_check_result: (a) => ({
          data: (a.p_checks as { ok: boolean }[]).every((c) => c.ok)
            ? 'passed'
            : 'failed',
          error: null,
        }),
      },
      {
        case_document_files: { [FILE]: { ...fileRow, status } },
        customer_documents: {
          [DOC]: docRow({
            media_url: null,
            storage_bucket: 'case-files',
            storage_path: 'a.pdf',
          }),
        },
      }
    );
    const result = classifyAndCheck({
      admin: f.admin,
      actor: ACTOR,
      fileId: FILE,
      docKey: 'passport',
      today: '2026-11-10',
      deps: { storage: fakeStorage({ objects }).storage },
    });
    return { f, result };
  };

  it('classifies and checks it again', async () => {
    const { f, result } = await run('superseded', {
      'case-files/a.pdf': await pdfBytes(),
    });
    expect((await result).status).toBe('passed');
    expect(f.rpcNames()).toContain('case_document_file_classify');
  });

  it('refuses one whose bytes are gone, before anything is classified', async () => {
    const { f, result } = await run('superseded', {});
    await expect(result).rejects.toMatchObject({ reason: 'FILE_STATE' });
    expect(f.rpcNames()).not.toContain('case_document_file_classify');
  });

  it('any other file without bytes still fails its checks, as before', async () => {
    const { result } = await run('failed', {});
    expect((await result).status).toBe('failed');
  });
});

describe('a file already filed as another document', () => {
  const setup = async (over: Record<string, unknown> = {}) => {
    const spec = [specRow, { ...specRow, doc_key: 'visa', position: 2 }];
    const f = fakeAdmin(
      {
        case_document_file_can_register: ok(true),
        customer_documents_record_internal: ok([
          { document_id: DOC, ref: 'r' },
        ]),
        case_document_file_register: ok(FILE),
        case_file_spec_rows: ok(spec),
        case_document_file_classify: cls,
        case_document_file_check_result: ok('passed'),
      },
      {
        case_document_files: { [FILE]: { ...fileRow, ...over } },
        customer_documents: {
          [DOC]: docRow({
            media_url: null,
            storage_bucket: 'case-files',
            storage_path: 'a.pdf',
          }),
        },
      }
    );
    const pdf = await pdfBytes();
    const st = fakeStorage({ objects: { 'case-files/a.pdf': pdf } });
    const deps = { storage: st.storage, clock };
    const common = { admin: f.admin, actor: ACTOR, deps };
    return {
      f,
      st,
      classify: (docKey: string, moveFrom?: string) =>
        classifyAndCheck({
          ...common,
          fileId: FILE,
          docKey,
          moveFrom,
          today: '2026-11-10',
        }),
      attach: (docKey: string, moveFrom?: string) =>
        attachCustomerDocument({
          ...common,
          caseId: CASE,
          customerDocumentId: DOC,
          docKey,
          moveFrom,
        }),
      upload: (docKey: string | null, moveFrom?: string) =>
        uploadStaffFile({
          ...common,
          caseId: CASE,
          accountId: 'acc',
          contactId: 'k1',
          file: { bytes: pdf, mime: 'application/pdf', originalName: 'a.pdf' },
          docKey,
          moveFrom,
        }),
    };
  };
  const refusal = {
    name: 'CaseFilesRefusedError',
    reason: 'ALREADY_FILED_AS',
    filedAs: 'passport',
  };

  it.each(['passed', 'pending_checks'])(
    'is refused when %s, naming it, with nothing read, classified or checked',
    async (status) => {
      const { f, st, classify } = await setup({ status });
      await expect(classify('visa')).rejects.toMatchObject(refusal);
      expect(f.rpcNames()).toEqual([]);
      expect(st.downloads).toEqual([]);
    }
  );

  it('is refused on attach, which has only registered it', async () => {
    const { f, attach } = await setup();
    await expect(attach('visa')).rejects.toMatchObject(refusal);
    expect(f.rpcNames()).toEqual(['case_document_file_register']);
  });

  it('is refused on upload of the same bytes, which has only registered it', async () => {
    const { f, upload } = await setup();
    await expect(upload('visa')).rejects.toMatchObject(refusal);
    expect(f.rpcNames()).toEqual([
      'case_document_file_can_register',
      'customer_documents_record_internal',
      'case_document_file_register',
    ]);
  });

  it('is not refused on an upload that picks no document', async () => {
    const { f, upload } = await setup();
    await expect(upload(null)).resolves.toMatchObject({ id: FILE });
    expect(f.rpcNames()).not.toContain('case_document_file_classify');
  });

  it.each(['classify', 'attach', 'upload'] as const)(
    'is moved by %s when moveFrom names it',
    async (how) => {
      const { f, ...act } = await setup();
      await act[how]('visa', 'passport');
      expect(f.rpcNames()).toContain('case_document_file_classify');
      expect(f.rpcNames()).toContain('case_document_file_check_result');
    }
  );

  it.each(['classify', 'attach', 'upload'] as const)(
    'already moved by somebody else is answered as it stands by %s',
    async (how) => {
      const { f, ...act } = await setup({ doc_key: 'visa' });
      const out = await act[how]('visa', 'passport');
      expect(out).toMatchObject({ status: 'passed', version: 1 });
      expect(f.rpcNames()).not.toContain('case_document_file_classify');
      expect(f.rpcNames()).not.toContain('case_document_file_check_result');
    }
  );

  it.each(['passed', 'pending_checks', 'superseded'])(
    'the same document is allowed when %s',
    async (status) => {
      const { f, classify } = await setup({ status });
      await classify('passport');
      expect(f.rpcNames()).toContain('case_document_file_classify');
    }
  );

  it.each([
    ['failed', 'passport'],
    ['superseded', 'passport'],
    ['unclassified', null],
  ])('another document is allowed when %s', async (status, doc_key) => {
    const { f, classify } = await setup({ status, doc_key });
    await classify('visa');
    expect(f.rpcNames()).toContain('case_document_file_classify');
  });
});

describe('a replaced file that would fail its checks', () => {
  it('is refused, naming the checks, with nothing classified', async () => {
    const f = fakeAdmin(
      { case_file_spec_rows: ok([{ ...specRow, min_valid_days: 180 }]) },
      {
        case_document_files: { [FILE]: { ...fileRow, status: 'superseded' } },
        customer_documents: { [DOC]: docRow() },
      }
    );
    await expect(
      classifyAndCheck({
        admin: f.admin,
        actor: ACTOR,
        fileId: FILE,
        docKey: 'passport',
        expiresOn: '2026-12-01',
        today: '2026-11-10',
        read: { kind: 'bytes', bytes: await pdfBytes() },
        deps: { storage: fakeStorage({}).storage, clock },
      })
    ).rejects.toMatchObject({
      reason: 'REUSE_WOULD_FAIL',
      failedChecks: [{ name: 'expiry', ok: false, detail: 'expiring' }],
    });
    expect(f.rpcNames()).toEqual(['case_file_spec_rows']);
  });
});

describe('a replaced file used again without a date', () => {
  const run = async (
    stored: string,
    over: { docKey?: string; expiresOn?: string | null; min?: number } = {}
  ) => {
    const spec = { ...specRow, min_valid_days: over.min ?? 180 };
    const f = fakeAdmin(
      {
        case_document_file_register: ok(FILE),
        case_file_spec_rows: ok([
          spec,
          { ...specRow, doc_key: 'visa', position: 2 },
        ]),
        case_document_file_classify: cls,
        case_document_file_check_result: ok('passed'),
      },
      {
        case_document_files: {
          [FILE]: { ...fileRow, status: 'superseded', expires_on: stored },
        },
        customer_documents: {
          [DOC]: docRow({
            media_url: null,
            storage_bucket: 'case-files',
            storage_path: 'a.pdf',
          }),
        },
      }
    );
    const st = fakeStorage({
      objects: { 'case-files/a.pdf': await pdfBytes() },
    });
    const outcome = await attachCustomerDocument({
      admin: f.admin,
      actor: ACTOR,
      caseId: CASE,
      customerDocumentId: DOC,
      docKey: over.docKey ?? 'passport',
      expiresOn: over.expiresOn ?? null,
      deps: { storage: st.storage, clock },
    }).catch((e: unknown) => e);
    const posted = f.calls.find(
      (c) => c.fn === 'case_document_file_check_result'
    );
    return { outcome, posted: posted?.args };
  };

  it('is checked against the date it was filed with, and refused', async () => {
    const { outcome, posted } = await run('2026-12-01');
    expect(outcome).toMatchObject({
      reason: 'REUSE_WOULD_FAIL',
      failedChecks: [{ name: 'expiry', ok: false, detail: 'expiring' }],
    });
    expect(posted).toBeUndefined();
  });

  it('keeps that date when it passes', async () => {
    const { posted } = await run('2031-01-01');
    expect(posted).toMatchObject({ p_expires_on: '2031-01-01' });
  });

  it('takes the date given instead', async () => {
    const { posted } = await run('2026-12-01', { expiresOn: '2032-01-01' });
    expect(posted).toMatchObject({ p_expires_on: '2032-01-01' });
  });

  it('does not carry it to another document', async () => {
    const { posted } = await run('2031-01-01', { docKey: 'visa' });
    expect(posted).toMatchObject({ p_doc_key: 'visa', p_expires_on: null });
  });
});

describe('"Use this one again" on a stale screen', () => {
  const run = async (over: Record<string, unknown>, docKey = 'passport') => {
    const f = fakeAdmin(
      {},
      {
        case_document_files: {
          [FILE]: { ...fileRow, classify_seq: 5, version: 3, ...over },
        },
        customer_documents: { [DOC]: docRow() },
      }
    );
    const st = fakeStorage({});
    const outcome = await classifyAndCheck({
      admin: f.admin,
      actor: ACTOR,
      fileId: FILE,
      docKey,
      reuse: true,
      expiresOn: '2026-12-01',
      today: '2026-11-10',
      deps: { storage: st.storage, clock },
    }).catch((e: unknown) => e);
    return { outcome, calls: f.rpcNames(), st };
  };

  it('already used again: answered as it stands, nothing classified', async () => {
    const { outcome, calls, st } = await run({ status: 'passed' });
    expect(outcome).toEqual({
      fileId: FILE,
      status: 'passed',
      classifySeq: 5,
      version: 3,
      renamedName: 'x.pdf',
      checks: [],
      pages: 1,
    });
    expect(calls).toEqual([]);
    expect(st.downloads).toEqual([]);
  });

  it.each([
    [{ status: 'pending_checks' }],
    [{ status: 'failed' }],
    [{ status: 'unclassified', doc_key: null }],
    [{ status: 'passed', doc_key: 'visa' }],
  ])('otherwise not a replaced file: refused (%o)', async (over) => {
    const { outcome, calls } = await run(over);
    expect(outcome).toMatchObject({ reason: 'FILE_STATE' });
    expect(calls).toEqual([]);
  });
});

describe('a file that changed since it was read', () => {
  const run = async (
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    over: {
      docKey: string;
      moveFrom?: string;
      reuse?: boolean;
      gone?: boolean;
    }
  ) => {
    const files: Record<string, unknown> = {
      [FILE]: { ...fileRow, ...before },
    };
    const spec = ['passport', 'visa', 'bank'].map((doc_key) => ({
      ...specRow,
      doc_key,
    }));
    const f = fakeAdmin(
      {
        case_file_spec_rows: ok(spec),
        case_document_file_classify: [
          () => {
            files[FILE] = { ...fileRow, ...after };
            return refuse('CHECK_MISMATCH')({});
          },
          cls,
        ],
        case_document_file_check_result: ok('passed'),
      },
      { case_document_files: files, customer_documents: { [DOC]: docRow() } }
    );
    const { gone, ...args } = over;
    const result = classifyAndCheck({
      admin: f.admin,
      actor: ACTOR,
      fileId: FILE,
      ...args,
      today: '2026-11-10',
      read: gone
        ? { kind: 'unreadable' }
        : { kind: 'bytes', bytes: await pdfBytes() },
      deps: { storage: fakeStorage({}).storage, clock },
    });
    const outcome = await result.catch((e: unknown) => e);
    const sent = f.calls.filter((c) => c.fn === 'case_document_file_classify');
    return { outcome, sent: sent.map((c) => c.args) };
  };

  it('classified by someone else as another document: refused, not moved', async () => {
    const { outcome, sent } = await run(
      { status: 'unclassified', doc_key: null, classify_seq: 0 },
      { status: 'pending_checks', doc_key: 'passport', classify_seq: 1 },
      { docKey: 'visa' }
    );
    expect(outcome).toMatchObject({
      reason: 'ALREADY_FILED_AS',
      filedAs: 'passport',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      p_expect_seq: 0,
      p_expect_status: 'unclassified',
    });
  });

  it('replaced, with its bytes gone: refused, not a failed newest version', async () => {
    const { outcome, sent } = await run(
      { status: 'passed' },
      { status: 'superseded' },
      { docKey: 'passport', gone: true }
    );
    expect(outcome).toMatchObject({ reason: 'FILE_STATE' });
    expect(sent).toHaveLength(1);
  });

  it('moveFrom names the document it no longer is: refused with the new one', async () => {
    const { outcome, sent } = await run(
      { doc_key: 'passport' },
      { doc_key: 'bank', classify_seq: 2 },
      { docKey: 'visa', moveFrom: 'passport' }
    );
    expect(outcome).toMatchObject({
      reason: 'ALREADY_FILED_AS',
      filedAs: 'bank',
    });
    expect(sent).toHaveLength(1);
  });

  it('used again by someone else and passed: a success, not a re-check', async () => {
    const { outcome, sent } = await run(
      { status: 'superseded' },
      { status: 'passed', classify_seq: 2, version: 3 },
      { docKey: 'passport', reuse: true }
    );
    expect(outcome).toMatchObject({
      status: 'passed',
      classifySeq: 2,
      version: 3,
    });
    expect(sent).toHaveLength(1);
  });

  it('used again by someone else, still being checked: refused', async () => {
    const { outcome, sent } = await run(
      { status: 'superseded' },
      { status: 'pending_checks', classify_seq: 2, version: 3 },
      { docKey: 'passport', reuse: true }
    );
    expect(outcome).toMatchObject({ reason: 'FILE_STATE' });
    expect(sent).toHaveLength(1);
  });

  it('moved by someone else at the same moment: a success', async () => {
    const { outcome, sent } = await run(
      { doc_key: 'passport' },
      { doc_key: 'visa', classify_seq: 2 },
      { docKey: 'visa', moveFrom: 'passport' }
    );
    expect(outcome).toMatchObject({ status: 'passed', classifySeq: 2 });
    expect(sent).toHaveLength(1);
  });

  it('is classified as it is now when that is still allowed', async () => {
    const { outcome, sent } = await run(
      { status: 'pending_checks' },
      { status: 'passed', classify_seq: 4 },
      { docKey: 'passport' }
    );
    expect(outcome).toMatchObject({ status: 'passed', classifySeq: 7 });
    expect(sent[1]).toMatchObject({
      p_expect_seq: 4,
      p_expect_status: 'passed',
    });
  });
});
