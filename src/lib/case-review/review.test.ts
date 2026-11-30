import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/ai/admin-client', () => ({ supabaseAdmin: vi.fn() }));

import { reviewCase, runCaseReviewTick, type ReviewDeps } from './review';

const CASE = '11111111-1111-4111-8111-111111111111';
const ACC = '22222222-2222-4222-8222-222222222222';
const OTHER_ACC = '33333333-3333-4333-8333-333333333333';

function fakeDb(
  opts: {
    enabled?: boolean;
    model?: boolean;
    queued?: number;
    mediaUrl?: string;
  } = {}
) {
  let queued = opts.queued ?? 1;
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const tables: Record<string, unknown[]> = {
    case_documents: [{ doc_key: 'passport', status: 'received' }],
    case_document_files: [
      {
        id: 'f1',
        doc_key: 'passport',
        version: 1,
        status: 'passed',
        checks: [],
        expires_on: null,
        customer_document_id: 'd1',
      },
    ],
    customer_documents: [
      {
        id: 'd1',
        sha256: null,
        mime: 'application/pdf',
        storage_bucket: opts.mediaUrl ? null : 'case-files',
        storage_path: opts.mediaUrl ? null : 'p',
        media_url: opts.mediaUrl ?? null,
      },
    ],
  };
  const query = (table: string) => {
    const q = {
      select: () => q,
      eq: () => q,
      in: () => q,
      then: (res: (v: { data: unknown; error: null }) => unknown) =>
        res({ data: tables[table] ?? [], error: null }),
    };
    return q;
  };
  const db = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'case_review_settings')
        return {
          data: [
            {
              review_enabled: opts.enabled ?? true,
              review_send_to_model: opts.model ?? false,
            },
          ],
          error: null,
        };
      if (fn === 'case_file_spec_rows')
        return {
          data: [
            { doc_key: 'passport', position: 1, required: true },
            { doc_key: 'trade_licence', position: 2, required: true },
          ],
          error: null,
        };
      if (fn === 'case_review_draft_create')
        return { data: [{ draft_id: 'dr1', created: true }], error: null };
      if (fn === 'case_review_claim')
        return {
          // A claimed case is not due again.
          data: queued-- > 0 ? [{ case_id: CASE, account_id: ACC }] : [],
          error: null,
        };
      return { data: null, error: null };
    }),
    from: (t: string) => query(t),
  };
  return { db, calls };
}

const deps = (db: unknown, over: Partial<ReviewDeps> = {}): ReviewDeps => ({
  db: db as never,
  storage: {} as never,
  now: () => new Date('2026-11-21T08:00:00Z'),
  read: async () => ({ kind: 'bytes', bytes: new Uint8Array([1]) }),
  ...over,
});

const draftArgs = (
  calls: Array<{ fn: string; args: Record<string, unknown> }>
) =>
  calls.find((c) => c.fn === 'case_review_draft_create')!.args as {
    p_body: {
      narrative: string;
      flags: Array<{ code: string; detail: string }>;
      checklist: Array<{ docKey: string; state: string }>;
    };
    p_source: string;
    p_input_hash: string;
  };

describe('reviewCase', () => {
  it('does nothing while the reviewer is off', async () => {
    const { db, calls } = fakeDb({ enabled: false });
    expect(await reviewCase(deps(db), CASE, ACC)).toEqual({
      ok: false,
      reason: 'off',
    });
    expect(calls.some((c) => c.fn === 'case_review_draft_create')).toBe(false);
  });

  it('writes the deterministic checklist without the model', async () => {
    const { db, calls } = fakeDb();
    const generate = vi.fn();
    const r = await reviewCase(deps(db, { generate }), CASE, ACC);
    expect(r).toMatchObject({ ok: true, narrativeSource: 'deterministic' });
    const a = draftArgs(calls);
    expect(a.p_body.checklist.map((i) => [i.docKey, i.state])).toEqual([
      ['passport', 'received'],
      ['trade_licence', 'missing'],
    ]);
    expect(a.p_body.narrative).toMatch(/^1 of 2 required documents received/);
    expect(a.p_input_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(generate).not.toHaveBeenCalled();
  });

  it('sends redacted text to the model for the narrative', async () => {
    const { db, calls } = fakeDb({ model: true });
    const generate = vi.fn(async () => ({
      text: 'Passport present; trade licence missing.',
      handoff: false,
      usage: null,
    }));
    const r = await reviewCase(
      deps(db, {
        loadConfig: async () =>
          ({ provider: 'openai', model: 'm', accountId: ACC }) as never,
        extract: async () => ({
          ok: true,
          text: 'Name AHMED, ID 784-1987-1234567-1 issued Dubai',
        }),
        generate: generate as never,
      }),
      CASE,
      ACC
    );
    expect(r).toMatchObject({ ok: true, narrativeSource: 'model' });
    const sent = (generate.mock.calls[0] as unknown[])[0] as {
      purpose: string;
      messages: Array<{ content: string }>;
    };
    expect(sent.purpose).toBe('case_review');
    expect(sent.messages[0]!.content).not.toContain('784-1987-1234567-1');
    expect(draftArgs(calls).p_body.narrative).toBe(
      'Passport present; trade licence missing.'
    );
  });

  it('flags a scan for a person and falls back on a model failure', async () => {
    const { db, calls } = fakeDb({ model: true });
    const r = await reviewCase(
      deps(db, {
        loadConfig: async () =>
          ({ provider: 'openai', model: 'm', accountId: ACC }) as never,
        extract: async () => ({ ok: false, reason: 'scanned' }),
        generate: (async () => {
          throw new Error('transfer_basis_required');
        }) as never,
      }),
      CASE,
      ACC
    );
    expect(r).toMatchObject({ ok: true, narrativeSource: 'deterministic' });
    expect(draftArgs(calls).p_body.flags.map((f) => f.code)).toEqual([
      'NEEDS_MANUAL_REVIEW',
      'MODEL_ERROR',
    ]);
  });

  it.each([
    ['mismatch', 'FILE_INTEGRITY'],
    ['unreadable', 'NEEDS_MANUAL_REVIEW'],
  ] as const)('flags a %s read as %s', async (kind, code) => {
    const { db, calls } = fakeDb({ model: true });
    const extract = vi.fn(async () => ({ ok: true as const, text: 't' }));
    await reviewCase(
      deps(db, {
        read: async () => ({ kind }),
        loadConfig: async () =>
          ({ provider: 'openai', model: 'm', accountId: ACC }) as never,
        extract: extract as never,
        generate: (async () => {
          throw new Error('off');
        }) as never,
      }),
      CASE,
      ACC
    );
    expect(extract).not.toHaveBeenCalled();
    const flags = draftArgs(calls).p_body.flags;
    expect(flags.map((f) => f.code)).toContain(code);
    const flag = flags.find((f) => f.code === code)!;
    if (kind === 'mismatch') {
      expect(flag.detail).toMatch(/differs from what was recorded/);
      expect(flag.detail).not.toMatch(/unreadable/);
    } else expect(flag.detail).toMatch(/not readable \(unreadable\)/);
  });

  it.each([
    ['its own account, from a private bucket', ACC, 1],
    ['another account', OTHER_ACC, 0],
  ])('reads an object of %s: %s, %i read(s)', async (_label, owner, reads) => {
    vi.stubEnv('SUPABASE_INTERNAL_URL', 'http://localhost:8000');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'svc-key');
    const f = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('/object/authenticated/')
        ? new Response(new Uint8Array([1]))
        : new Response('Bucket not found', { status: 400 })
    );
    vi.stubGlobal('fetch', f);
    try {
      const { db } = fakeDb({
        model: true,
        mediaUrl: `https://x/storage/v1/object/public/chat-media/account-${owner}/inbound/p.pdf`,
      });
      const extract = vi.fn(async () => ({ ok: true as const, text: 't' }));
      await reviewCase(
        deps(db, {
          read: undefined,
          loadConfig: async () =>
            ({ provider: 'openai', model: 'm', accountId: ACC }) as never,
          extract: extract as never,
          generate: (async () => {
            throw new Error('off');
          }) as never,
        }),
        CASE,
        ACC
      );
      expect(f).toHaveBeenCalledTimes(reads);
      expect(extract).toHaveBeenCalledTimes(reads);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('says so when the model is on but no AI key is configured', async () => {
    const { db, calls } = fakeDb({ model: true });
    await reviewCase(deps(db, { loadConfig: async () => null }), CASE, ACC);
    expect(draftArgs(calls).p_body.flags.map((f) => f.code)).toEqual([
      'MODEL_NOT_CONFIGURED',
    ]);
  });
});

describe('runCaseReviewTick', () => {
  it('reviews each claimed case and settles it', async () => {
    const { db, calls } = fakeDb();
    expect(await runCaseReviewTick(deps(db))).toEqual({
      claimed: 1,
      drafted: 1,
      failed: 0,
    });
    expect(calls.find((c) => c.fn === 'case_review_finish')!.args).toEqual({
      p_case: CASE,
      p_ok: true,
      p_error: null,
    });
  });

  it('claims one case at a time, up to the limit', async () => {
    const { db, calls } = fakeDb({ queued: 5 });
    expect((await runCaseReviewTick(deps(db), 3)).claimed).toBe(3);
    const claims = calls.filter((c) => c.fn === 'case_review_claim');
    expect(claims.map((c) => c.args.p_limit)).toEqual([1, 1, 1]);
  });

  it('starts no new case after 40 seconds', async () => {
    const { db, calls } = fakeDb({ queued: 5 });
    const start = Date.parse('2026-11-21T08:00:00Z');
    // Every settled case took 25 seconds.
    const now = () =>
      new Date(
        start +
          calls.filter((c) => c.fn === 'case_review_finish').length * 25_000
      );
    expect(await runCaseReviewTick(deps(db, { now }))).toEqual({
      claimed: 2,
      drafted: 2,
      failed: 0,
    });
    expect(calls.filter((c) => c.fn === 'case_review_claim')).toHaveLength(2);
  });
});
