import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  rpc: vi.fn(),
  maybeSingle: vi.fn(),
  tables: [] as string[],
}));

const from = vi.fn((table: string) => {
  m.tables.push(table);
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: () => m.maybeSingle(table),
  };
  return chain;
});

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: m.getCurrentAccount,
}));

const ID = '11111111-1111-4111-8111-111111111111';
const DOC = '33333333-3333-4333-8333-333333333333';
const READING = '44444444-4444-4444-8444-444444444444';

beforeEach(() => {
  vi.clearAllMocks();
  m.tables.length = 0;
  m.maybeSingle.mockImplementation(async (table: string) => ({
    data: { id: table === 'customer_doc_readings' ? READING : DOC },
    error: null,
  }));
  m.getCurrentAccount.mockResolvedValue({
    supabase: { rpc: m.rpc, from },
    userId: 'u-me',
    accountId: 'acct-1',
    role: 'agent',
  });
  m.rpc.mockResolvedValue({ data: 'confirmed', error: null });
});

import { POST } from './route';

const post = (body: unknown, id = ID, docId = DOC) =>
  POST(
    new Request(`http://x/api/contacts/${id}/documents/${docId}/reading`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id, docId }) }
  );

describe('POST …/documents/[docId]/reading', () => {
  it('confirms with the corrected text through the RPC', async () => {
    const res = await post({ action: 'confirm', text: 'ID 784' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'confirmed' });
    expect(m.rpc).toHaveBeenCalledWith('doc_reading_confirm', {
      p_reading: READING,
      p_text: 'ID 784',
    });
    expect(m.tables).toEqual(['customer_documents', 'customer_doc_readings']);
  });

  it('confirms as read without text', async () => {
    await post({ action: 'confirm' });
    expect(m.rpc).toHaveBeenCalledWith('doc_reading_confirm', {
      p_reading: READING,
      p_text: null,
    });
  });

  it('queues a reading on retry', async () => {
    m.rpc.mockResolvedValue({ data: 'pending', error: null });
    const res = await post({ action: 'retry' });
    expect(await res.json()).toEqual({ status: 'pending' });
    expect(m.rpc).toHaveBeenCalledWith('doc_reading_retry', {
      p_document: DOC,
    });
  });

  it('refuses an unknown action, bad ids and over-long text', async () => {
    expect((await post({ action: 'delete' })).status).toBe(400);
    expect((await post({ action: 'retry' }, 'x')).status).toBe(400);
    expect(
      (await post({ action: 'confirm', text: 'a'.repeat(60_001) })).status
    ).toBe(422);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it('is 404 when the document is not that customer’s', async () => {
    m.maybeSingle.mockResolvedValue({ data: null, error: null });
    expect((await post({ action: 'retry' })).status).toBe(404);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ['NOT_ALLOWED', 403],
    ['NOT_FOUND', 404],
    ['STATE', 409],
  ])('maps hint %s to %i', async (hint, status) => {
    m.rpc.mockResolvedValue({ data: null, error: { hint, code: 'P0001' } });
    expect((await post({ action: 'confirm' })).status).toBe(status);
  });
});
