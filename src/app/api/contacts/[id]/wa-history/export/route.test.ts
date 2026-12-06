import { beforeEach, describe, expect, it, vi } from 'vitest';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { MESSAGE_CSV_COLUMNS } from '@/lib/wa-history/http';
import {
  fakeClient,
  fakeState,
  type FakeState,
} from '@/lib/wa-history/test-db';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  supabaseAdmin: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (err: unknown) => {
    const status = (err as { status?: number }).status ?? 500;
    return Response.json({ error: `status_${status}` }, { status });
  },
}));

vi.mock('@/lib/ai/admin-client', () => ({
  supabaseAdmin: mocks.supabaseAdmin,
}));

import { EXPORT_PAGE_ROWS, GET } from './route';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';

let state: FakeState;
let role: AccountRole;

function call(query = '', id = CONTACT) {
  return GET(
    new Request(`http://app.test/api/contacts/${id}/wa-history/export${query}`),
    { params: Promise.resolve({ id }) }
  );
}

function message(i: number) {
  const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`;
  return {
    id,
    sent_at: `2026-12-01T00:00:00.${String(i).padStart(3, '0')}Z`,
    body: `m${i}`,
    reactions: [{ emoji: 'ok' }],
    raw: { key: { id: `k${i}` }, message: { conversation: `m${i}` } },
  };
}

function messageCalls() {
  return state.calls.filter((c) => c.table === 'wa_history_messages');
}

beforeEach(() => {
  state = fakeState();
  role = 'admin';
  state.results.contacts = { data: { id: CONTACT, account_id: ACCOUNT } };
  mocks.supabaseAdmin.mockReset();
  mocks.supabaseAdmin.mockImplementation(() => fakeClient(state, 'admin'));
  mocks.requireRole.mockReset();
  mocks.requireRole.mockImplementation(async (min: AccountRole) => {
    if (!hasMinRole(role, min))
      throw Object.assign(new Error('forbidden'), { status: 403 });
    return {
      supabase: fakeClient(state, 'rls'),
      userId: USER,
      accountId: ACCOUNT,
      role,
    };
  });
});

describe('GET /api/contacts/[id]/wa-history/export', () => {
  it('streams a lossless JSON attachment, raw included, page by page', async () => {
    const first = Array.from({ length: EXPORT_PAGE_ROWS }, (_, i) =>
      message(i)
    );
    const second = [message(EXPORT_PAGE_ROWS)];
    const imports = [{ id: 'imp-1', status: 'done' }];
    state.results.wa_history_imports = { data: imports, error: null };
    state.results.wa_history_messages = [
      { data: first, error: null },
      { data: second, error: null },
    ];

    const res = await call('?format=json');

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(res.headers.get('Content-Disposition')).toMatch(
      new RegExp(
        `^attachment; filename="whatsapp-history-${CONTACT}-.*\\.json"$`
      )
    );
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const doc = JSON.parse(await res.text());
    expect(doc.contact_id).toBe(CONTACT);
    expect(doc.imports).toEqual(imports);
    expect(doc.messages).toEqual([...first, ...second]);
    expect(doc.messages[0].raw).toEqual(first[0].raw);

    expect(mocks.requireRole).toHaveBeenCalledWith('admin');
    expect(state.calls[0]).toMatchObject({ table: 'contacts' });
    expect(state.calls.every((c) => c.client === 'rls')).toBe(true);
    const selects = messageCalls().filter((c) => c.op === 'select');
    expect(selects.map((c) => c.args)).toEqual([['*'], ['*']]);
    // The second page continues after the last row of the first.
    const last = first[first.length - 1];
    expect(messageCalls().filter((c) => c.op === 'or')).toEqual([
      expect.objectContaining({
        args: [
          `sent_at.gt."${last.sent_at}",and(sent_at.eq."${last.sent_at}",id.gt.${last.id})`,
        ],
      }),
    ]);
    expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
  });

  it('exports JSON by default', async () => {
    state.results.wa_history_imports = { data: [], error: null };
    state.results.wa_history_messages = { data: [], error: null };
    const res = await call();
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(JSON.parse(await res.text())).toMatchObject({
      imports: [],
      messages: [],
    });
  });

  it('exports CSV without raw, as an attachment', async () => {
    state.results.wa_history_messages = { data: [message(1)], error: null };

    const res = await call('?format=csv');

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toMatch(
      /^attachment; filename=".*\.csv"$/
    );
    const text = await res.text();
    const [header, row] = text.replace(/^﻿/, '').split('\r\n');
    expect(header).toBe(MESSAGE_CSV_COLUMNS.map((c) => `"${c}"`).join(','));
    expect(header).not.toContain('"raw"');
    expect(row).toContain('"m1"');
    expect(row).toContain('"[{""emoji"":""ok""}]"');
    expect(text).not.toContain('conversation');
    const select = messageCalls().find((c) => c.op === 'select');
    expect(String(select?.args[0]).split(', ')).not.toContain('raw');
  });

  it('refuses an unknown format with 400', async () => {
    const res = await call('?format=xml');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_format' });
    expect(state.calls).toEqual([]);
  });

  it.each(['team_leader', 'agent', 'viewer'] as const)(
    'refuses a %s (owner/admin only)',
    async (r) => {
      role = r;
      const res = await call();
      expect(res.status).toBe(403);
      expect(state.calls).toEqual([]);
    }
  );

  it.each([
    ['hidden by RLS', null],
    ['in another account', { id: CONTACT, account_id: OTHER_ACCOUNT }],
  ])(
    'is 404 when the contact is %s, and reads nothing else',
    async (_, row) => {
      state.results.contacts = { data: row, error: null };

      const res = await call();

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'not_found' });
      expect(state.calls.every((c) => c.table === 'contacts')).toBe(true);
      expect(mocks.supabaseAdmin).not.toHaveBeenCalled();
    }
  );
});
