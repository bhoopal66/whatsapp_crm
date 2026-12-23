import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { encrypt } from './encryption';
import {
  findOrCreateContact,
  findOrCreatePersonalChat,
} from './inbound-pipeline';
import {
  OpenWAError,
  getChatHistory,
  getContactPhone,
  getSession,
  listChats,
  type OpenWAChatSummary,
  type OpenWAHistoryMessage,
} from './openwa-api';
import {
  PAUSED_RETRY_MS,
  historyMessageToRow,
  isImportableChat,
  runPersonalHistoryImportTick,
} from './personal-history-import';
import {
  MediaRecoveryReadError,
  recoverChatMedia,
} from './personal-media-recovery';
import { findExistingContact } from '@/lib/contacts/dedupe';

vi.mock('./inbound-pipeline', () => ({
  findOrCreateContact: vi.fn(),
  findOrCreatePersonalChat: vi.fn(),
}));
vi.mock('@/lib/contacts/dedupe', () => ({ findExistingContact: vi.fn() }));
vi.mock('./personal-media-recovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./personal-media-recovery')>()),
  recoverChatMedia: vi.fn(),
}));
vi.mock('./openwa-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./openwa-api')>()),
  listChats: vi.fn(),
  getChatHistory: vi.fn(),
  getContactPhone: vi.fn(),
  getSession: vi.fn(),
}));

const OWNER = 'user-owner';
const CONFIG = 'cfg-1';
const ACCOUNT = 'acc-1';
const ctx = { ownerId: OWNER, channelId: CONFIG };

function msg(over: Partial<OpenWAHistoryMessage>): OpenWAHistoryMessage {
  return {
    id: 'false_971500000001@c.us_AAA',
    body: '',
    type: 'text',
    timestamp: 1700000000,
    fromMe: false,
    ...over,
  };
}

// ============================================================
// Mapping
// ============================================================

describe('historyMessageToRow', () => {
  it('maps a customer text', () => {
    expect(historyMessageToRow(msg({ body: ' hello ' }), ctx)).toEqual({
      sender_type: 'customer',
      sender_id: null,
      content_type: 'text',
      content_text: 'hello',
      message_id: 'false_971500000001@c.us_AAA',
      status: 'delivered',
      provider: 'openwa',
      channel_id: CONFIG,
      created_at: '2023-11-14T22:13:20.000Z',
    });
  });

  it("maps the owner's own message as an agent row sent by the owner", () => {
    const row = historyMessageToRow(msg({ body: 'hi', fromMe: true }), ctx);
    expect(row).toMatchObject({
      sender_type: 'agent',
      sender_id: OWNER,
      status: 'sent',
    });
  });

  const vcard =
    'BEGIN:VCARD\nVERSION:3.0\nFN:Sara K\nTEL:+971501112222\nEND:VCARD';
  it.each<[Partial<OpenWAHistoryMessage>, string | null]>([
    [{ type: 'image', body: 'look' }, '[photo]\nlook'],
    [{ type: 'image' }, '[photo]'],
    [{ type: 'video', body: 'clip' }, '[video]\nclip'],
    [{ type: 'document', body: 'cv.pdf' }, '[document]\ncv.pdf'],
    [{ type: 'audio' }, '[audio]'],
    [{ type: 'voice' }, '[voice note]'],
    [{ type: 'sticker' }, '[sticker]'],
    [
      { type: 'location', location: { description: 'Office', address: 'X' } },
      '[location: Office]',
    ],
    [
      { type: 'location', location: { address: 'Marina' } },
      '[location: Marina]',
    ],
    [{ type: 'contact', body: vcard }, 'Contact: Sara K'],
    [{ type: 'poll', poll: { name: 'Lunch?' } }, '[poll: Lunch?]'],
    [{ type: 'call' }, '[call]'],
    [{ type: 'text', body: '   ' }, null],
    [{ type: 'contact', body: '' }, null],
    [{ type: 'revoked' }, null],
    [{ type: 'order' }, null],
    [{ type: 'product' }, null],
    [{ type: 'unknown' }, null],
  ])('maps %o to %j', (over, text) => {
    const row = historyMessageToRow(msg(over), ctx);
    expect(row?.content_text ?? null).toBe(text);
  });

  it('drops a message without an id or a timestamp', () => {
    expect(historyMessageToRow(msg({ id: '', body: 'x' }), ctx)).toBeNull();
    expect(
      historyMessageToRow(msg({ body: 'x', timestamp: undefined }), ctx)
    ).toBeNull();
  });
});

describe('isImportableChat', () => {
  const chat = (over: Partial<OpenWAChatSummary>): OpenWAChatSummary => ({
    id: '971500000001@c.us',
    name: null,
    kind: 'individual',
    isGroup: false,
    timestamp: 1,
    ...over,
  });
  it('takes one-to-one chats only', () => {
    expect(isImportableChat(chat({}))).toBe(true);
    expect(isImportableChat(chat({ id: '123@lid' }))).toBe(true);
    expect(
      isImportableChat(chat({ id: '1@g.us', kind: 'group', isGroup: true }))
    ).toBe(false);
    expect(isImportableChat(chat({ kind: 'channel' }))).toBe(false);
    expect(isImportableChat(chat({ kind: 'status' }))).toBe(false);
    expect(isImportableChat(chat({ kind: 'broadcast' }))).toBe(false);
    expect(isImportableChat(chat({ id: 'status@broadcast' }))).toBe(false);
  });
});

// ============================================================
// Fake database
// ============================================================

type Row = Record<string, unknown>;

/** 378's columns on personal_history_import_chats, with their defaults. */
const MEDIA_COLUMNS: Row = {
  media_status: null,
  media_attempts: 0,
  media_recovered: 0,
  conversation_id: null,
};

/**
 * `pre378`: the database 378 was not applied to. A read or filter naming
 * one of its columns fails with 42703, a write with PGRST204.
 */
function fakeDb(
  tables: Record<string, Row[]>,
  opts: { pre378?: boolean } = {}
) {
  tables.profiles ??= [
    { id: 'p1', user_id: OWNER, account_id: ACCOUNT, deactivated_at: null },
    { id: 'p2', user_id: 'u-2', account_id: ACCOUNT, deactivated_at: null },
  ];
  const CHATS = 'personal_history_import_chats';
  const withDefaults = (r: Row): Row =>
    opts.pre378
      ? { messages_imported: 0, ...r }
      : { messages_imported: 0, ...MEDIA_COLUMNS, ...r };
  tables[CHATS] = (tables[CHATS] ?? []).map(withDefaults);
  const missing = (table: string, cols: string[]) =>
    opts.pre378 &&
    table === CHATS &&
    cols.some((c) => Object.hasOwn(MEDIA_COLUMNS, c));
  const seen = new Set<string>();
  const rpcCalls: Array<{ name: string; args: Row }> = [];
  const failRpc: Record<string, string> = {};
  /** Every refused undefined-column call, as `<op> <code>`. */
  const undefinedColumnCalls: string[] = [];

  function from(table: string) {
    tables[table] ??= [];
    let op: 'select' | 'update' | 'upsert' = 'select';
    let patch: Row = {};
    let upsertRows: Row[] = [];
    let conflict: string[] = [];
    const filters: Array<(r: Row) => boolean> = [];
    const named: string[] = [];
    let orderBy: { col: string; asc: boolean } | null = null;
    let max = Infinity;
    const filter = (col: string, f: (r: Row) => boolean) => {
      named.push(col);
      filters.push(f);
      return b;
    };

    const run = () => {
      const rows = tables[table];
      if (op === 'upsert') {
        for (const r of upsertRows) {
          const dup = rows.some((x) => conflict.every((k) => x[k] === r[k]));
          if (!dup) {
            rows.push(table === CHATS ? withDefaults({ ...r }) : { ...r });
          }
        }
        return { data: null, error: null };
      }
      if (op === 'update' && missing(table, Object.keys(patch))) {
        undefinedColumnCalls.push('update PGRST204');
        return {
          data: null,
          error: { code: 'PGRST204', message: 'Could not find the column' },
        };
      }
      if (missing(table, named)) {
        undefinedColumnCalls.push(`${op} 42703`);
        return {
          data: null,
          error: { code: '42703', message: 'column does not exist' },
        };
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'update') {
        hit.forEach((r) => Object.assign(r, patch));
        return { data: null, error: null };
      }
      if (orderBy) {
        const { col, asc } = orderBy;
        hit.sort((a, b) => {
          const x = String(a[col] ?? '');
          const y = String(b[col] ?? '');
          return asc ? x.localeCompare(y) : y.localeCompare(x);
        });
      }
      return { data: hit.slice(0, max).map((r) => ({ ...r })), error: null };
    };

    const b = {
      select: (cols = '*') => (
        named.push(...cols.split(',').map((c) => c.trim())),
        b
      ),
      update: (p: Row) => ((op = 'update'), (patch = p), b),
      upsert: (rows: Row[], o: { onConflict: string }) => {
        op = 'upsert';
        upsertRows = rows;
        conflict = o.onConflict.split(',');
        return b;
      },
      eq: (col: string, v: unknown) => filter(col, (r) => r[col] === v),
      in: (col: string, vs: unknown[]) =>
        filter(col, (r) => vs.includes(r[col])),
      gt: (col: string, v: number) => filter(col, (r) => Number(r[col]) > v),
      lt: (col: string, v: number) => filter(col, (r) => Number(r[col]) < v),
      is: (col: string, v: null) => filter(col, (r) => (r[col] ?? null) === v),
      not: (col: string) => filter(col, (r) => r[col] != null),
      // PostgREST `or`, as `<col>.is.null` / `<col>.eq.<value>` terms.
      or: (expr: string) => {
        const terms = expr.split(',').map((t) => {
          const [col, op, ...rest] = t.split('.');
          const v = rest.join('.');
          if (op === 'is' && v === 'null')
            return { col, test: (r: Row) => (r[col] ?? null) === null };
          if (op === 'eq') return { col, test: (r: Row) => r[col] === v };
          throw new Error(`unsupported or term ${t}`);
        });
        named.push(...terms.map((t) => t.col));
        filters.push((r) => terms.some((t) => t.test(r)));
        return b;
      },
      order: (col: string, o: { ascending: boolean }) => (
        (orderBy = { col, asc: o.ascending }),
        b
      ),
      limit: (n: number) => ((max = n), b),
      maybeSingle: async () => {
        const { data, error } = run();
        return { data: ((data ?? []) as Row[])[0] ?? null, error };
      },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
        Promise.resolve(run()).then(ok, bad),
    };
    return b;
  }

  async function rpc(name: string, args: Row) {
    rpcCalls.push({ name, args });
    if (failRpc[name]) return { data: null, error: { message: failRpc[name] } };
    if (name === 'claim_personal_history_import') {
      const job = tables.personal_history_imports.find(
        (j) =>
          ['queued', 'listing', 'running', 'paused'].includes(
            String(j.status)
          ) &&
          (j.lease_until == null ||
            (j.lease_until !== 'leased' &&
              Date.parse(String(j.lease_until)) < Date.now()))
      );
      if (!job) return { data: [], error: null };
      job.lease_until = 'leased';
      return { data: [{ ...job }], error: null };
    }
    if (name === 'import_history_rows') {
      let n = 0;
      for (const r of args.p_rows as Row[]) {
        const key = `${args.p_conversation_id}:${r.message_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        n++;
      }
      return { data: n, error: null };
    }
    throw new Error(`unexpected rpc ${name}`);
  }

  const client = { from, rpc } as unknown as SupabaseClient;
  return { client, tables, rpcCalls, failRpc, undefinedColumnCalls };
}

function configRow(over: Row = {}): Row {
  return {
    id: CONFIG,
    account_id: ACCOUNT,
    provider: 'openwa',
    label: null,
    phone_number_id: 'sess-1',
    waba_id: '971509999999',
    access_token: encrypt('op-key'),
    app_secret: null,
    is_primary: false,
    mirror_inbound_media: true,
    status: 'connected',
    created_at: '2026-11-01T00:00:00Z',
    connected_at: '2026-11-01T00:00:00Z',
    is_personal: true,
    user_id: OWNER,
    ...over,
  };
}

function chatSummary(
  id: string,
  ts: number,
  over: Partial<OpenWAChatSummary> = {}
) {
  return {
    id,
    name: `n-${id}`,
    kind: 'individual',
    isGroup: false,
    timestamp: ts,
    ...over,
  };
}

const listChatsMock = vi.mocked(listChats);
const historyMock = vi.mocked(getChatHistory);
const phoneMock = vi.mocked(getContactPhone);
const sessionMock = vi.mocked(getSession);
const contactMock = vi.mocked(findOrCreateContact);
const chatMock = vi.mocked(findOrCreatePersonalChat);
const recoverMock = vi.mocked(recoverChatMedia);
const existingContactMock = vi.mocked(findExistingContact);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  recoverMock.mockResolvedValue({
    placeholders: 0,
    recovered: 0,
    unavailable: 0,
  });
  existingContactMock.mockResolvedValue(null);
  contactMock.mockImplementation(async (_a, _o, phone) => ({
    contact: { id: `contact-${phone}` },
    wasCreated: true,
  }));
  chatMock.mockImplementation(async (_db, _a, contactId) => ({
    conversation: { id: `conv-${contactId}` },
    created: true,
  }));
  historyMock.mockImplementation(async ({ chatId }) => [
    msg({ id: `${chatId}-1`, body: 'hi' }),
    msg({ id: `${chatId}-2`, body: 'yo', fromMe: true }),
    msg({ id: `${chatId}-3`, type: 'revoked' }),
  ]);
});

const noPause = { pauseMs: 0, sleep: async () => {} };

function job(db: ReturnType<typeof fakeDb>) {
  return db.tables.personal_history_imports[0];
}
function chatRow(db: ReturnType<typeof fakeDb>, chatId: string) {
  return db.tables.personal_history_import_chats.find(
    (c) => c.chat_id === chatId
  );
}

/** The lease is kept for PAUSED_RETRY_MS, so the next job gets a turn. */
function expectSteppedAside(db: ReturnType<typeof fakeDb>) {
  const held = Date.parse(String(job(db).lease_until)) - Date.now();
  expect(held).toBeGreaterThan(PAUSED_RETRY_MS - 10_000);
}

// ============================================================
// The tick
// ============================================================

describe('runPersonalHistoryImportTick', () => {
  it('enqueues, lists, imports every chat and finishes in one tick', async () => {
    const db = fakeDb({
      whatsapp_config: [
        configRow(),
        configRow({ id: 'cfg-company', is_personal: false }),
      ],
    });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('971500000001@c.us', 100),
      chatSummary('1203@g.us', 300, { kind: 'group', isGroup: true }),
      chatSummary('555@lid', 200),
    ]);
    phoneMock.mockResolvedValueOnce('971500000002');

    const res = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(res).toMatchObject({
      enqueued: 1,
      configId: CONFIG,
      status: 'done',
    });
    expect(db.tables.personal_history_imports).toHaveLength(1);
    expect(job(db)).toMatchObject({
      status: 'done',
      chats_total: 2,
      chats_done: 2,
      messages_imported: 4,
      lease_until: null,
      last_error: null,
    });
    expect(job(db).finished_at).toBeTruthy();
    expect(listChatsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'op-key',
        sessionId: 'sess-1',
        limit: 1000,
        offset: 0,
      })
    );
    // Newest chat first: the @lid one (ts 200) before the @c.us one.
    expect(historyMock.mock.calls.map((c) => c[0].chatId)).toEqual([
      '555@lid',
      '971500000001@c.us',
    ]);
    expect(historyMock).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 2000, deep: true, timeoutMs: 40_000 })
    );
    expect(phoneMock).toHaveBeenCalledWith(
      expect.objectContaining({ contactId: '555@lid' })
    );
    // The owner creates the contact, and no phone-book name renames one.
    expect(contactMock).toHaveBeenCalledWith(
      ACCOUNT,
      OWNER,
      '971500000002',
      'n-555@lid',
      { rename: false }
    );
    const imports = db.rpcCalls.filter((c) => c.name === 'import_history_rows');
    expect(imports[0].args.p_conversation_id).toBe('conv-contact-971500000002');
    expect(imports[0].args.p_rows).toHaveLength(2);
    expect(chatRow(db, '555@lid')).toMatchObject({
      status: 'done',
      messages_imported: 2,
    });
  });

  it('skips an @lid chat with no phone, and a chat with the own number', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('555@lid', 200),
      chatSummary('971509999999@c.us', 100),
    ]);
    phoneMock.mockResolvedValueOnce(null);

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(chatRow(db, '555@lid')).toMatchObject({ status: 'skipped' });
    expect(chatRow(db, '971509999999@c.us')).toMatchObject({
      status: 'skipped',
    });
    expect(historyMock).not.toHaveBeenCalled();
    expect(job(db)).toMatchObject({ status: 'done', messages_imported: 0 });
  });

  it('stops the tick, keeping the chat, when the contact lookup fails', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([chatSummary('971500000001@c.us', 1)]);
    contactMock.mockRejectedValueOnce(new Error('Contact lookup failed'));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      status: 'pending',
    });
    expect(job(db).last_error).toContain('contact lookup');
  });

  it('steps aside at the gateway’s request limit: it is not the chat’s fault', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('971500000001@c.us', 2),
      chatSummary('971500000002@c.us', 1),
    ]);
    historyMock.mockRejectedValue(
      new OpenWAError('ThrottlerException: Too Many Requests', 429, {
        retryAfterSeconds: 3000,
      })
    );

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(historyMock).toHaveBeenCalledTimes(1);
    for (const id of ['971500000001@c.us', '971500000002@c.us']) {
      expect(chatRow(db, id)).toMatchObject({ status: 'pending' });
      expect(chatRow(db, id)?.attempts ?? 0).toBe(0);
    }
    expect(job(db).status).toBe('running');
    expect(Date.parse(String(job(db).lease_until))).toBeGreaterThan(Date.now());
  });

  it('steps the read limit down after a timeout, then fails the chat after 3 tries', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([chatSummary('971500000001@c.us', 1)]);
    historyMock.mockRejectedValue(
      new OpenWAError('OpenWA request failed: timeout', 503)
    );

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 600_000,
      ...noPause,
    });

    expect(historyMock.mock.calls.map((c) => c[0].limit)).toEqual([
      2000, 500, 100,
    ]);
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      status: 'failed',
      attempts: 3,
      next_limit: 100,
    });
    expect(String(chatRow(db, '971500000001@c.us')?.last_error)).toContain(
      'timeout'
    );
    expect(job(db)).toMatchObject({ status: 'done', lease_until: null });
  });

  it('retries at the smaller limit after one timeout and imports', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([chatSummary('971500000001@c.us', 1)]);
    historyMock.mockRejectedValueOnce(new OpenWAError('gateway', 504));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 600_000,
      ...noPause,
    });

    expect(historyMock.mock.calls.map((c) => c[0].limit)).toEqual([2000, 500]);
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      status: 'done',
      attempts: 1,
      next_limit: 500,
      messages_imported: 2,
    });
  });

  it('stops when the budget is spent and leaves the rest pending', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('971500000001@c.us', 3),
      chatSummary('971500000002@c.us', 2),
      chatSummary('971500000003@c.us', 1),
    ]);
    let t = 0;
    const base = historyMock.getMockImplementation()!;
    historyMock.mockImplementation(async (args) => {
      t += 20_000;
      return base(args);
    });

    const res = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 45_000,
      now: () => t,
      ...noPause,
    });

    expect(historyMock).toHaveBeenCalledTimes(2);
    expect(historyMock.mock.calls[1][0].timeoutMs).toBe(20_000);
    expect(chatRow(db, '971500000003@c.us')).toMatchObject({
      status: 'pending',
    });
    expect(job(db)).toMatchObject({
      status: 'running',
      chats_total: 3,
      chats_done: 2,
      messages_imported: 4,
      lease_until: null,
    });
    expect(res).toMatchObject({ chatsDone: 2, messagesImported: 4 });
  });

  it('pauses a job whose number is disconnected, touching no gateway', async () => {
    const db = fakeDb({
      whatsapp_config: [configRow({ status: 'disconnected' })],
      personal_history_imports: [
        {
          config_id: CONFIG,
          account_id: ACCOUNT,
          user_id: OWNER,
          status: 'running',
          lease_until: null,
        },
      ],
    });

    const res = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(res.status).toBe('paused');
    // It steps aside for PAUSED_RETRY_MS instead of releasing at once.
    expect(job(db).status).toBe('paused');
    const held = Date.parse(String(job(db).lease_until)) - Date.now();
    expect(held).toBeGreaterThan(PAUSED_RETRY_MS - 60_000);
    expect(held).toBeLessThanOrEqual(PAUSED_RETRY_MS);
    expect(listChatsMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it('reads nothing more of a phone whose owner was deactivated', async () => {
    const db = fakeDb({
      whatsapp_config: [configRow()],
      profiles: [
        {
          id: 'p1',
          user_id: OWNER,
          account_id: ACCOUNT,
          deactivated_at: '2026-11-20T00:00:00Z',
        },
      ],
    });
    const res = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(res.status).toBe('paused');
    expect(listChatsMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
  });

  it('lets a newer job run while an older one waits on a logged-out number', async () => {
    const db = fakeDb({
      whatsapp_config: [
        configRow({ status: 'disconnected' }),
        configRow({ id: 'cfg-2', phone_number_id: 'sess-2', user_id: 'u-2' }),
      ],
      personal_history_imports: [
        {
          config_id: CONFIG,
          account_id: ACCOUNT,
          user_id: OWNER,
          status: 'paused',
          lease_until: null,
        },
        {
          config_id: 'cfg-2',
          account_id: ACCOUNT,
          user_id: 'u-2',
          status: 'queued',
          lease_until: null,
        },
      ],
    });
    listChatsMock.mockResolvedValue([]);

    const first = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(first).toMatchObject({ configId: CONFIG, status: 'paused' });

    const second = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(second).toMatchObject({ configId: 'cfg-2', status: 'done' });
  });

  it('is done when nothing is pending', async () => {
    const db = fakeDb({
      whatsapp_config: [configRow()],
      personal_history_imports: [
        {
          config_id: CONFIG,
          account_id: ACCOUNT,
          user_id: OWNER,
          status: 'running',
          lease_until: null,
        },
      ],
      personal_history_import_chats: [
        { config_id: CONFIG, chat_id: 'a@c.us', status: 'done' },
      ],
    });

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(job(db)).toMatchObject({ status: 'done', lease_until: null });
    expect(job(db).finished_at).toBeTruthy();
    expect(listChatsMock).not.toHaveBeenCalled();
  });

  it('imports nothing twice when a chat is replayed', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValue([chatSummary('971500000001@c.us', 1)]);
    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(job(db).messages_imported).toBe(2);

    // A lost "done" write: the chat is read and sent again.
    chatRow(db, '971500000001@c.us')!.status = 'pending';
    job(db).status = 'running';
    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    const imports = db.rpcCalls.filter((c) => c.name === 'import_history_rows');
    expect(imports).toHaveLength(2);
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      status: 'done',
      messages_imported: 0,
    });
    expect(job(db)).toMatchObject({ status: 'done', messages_imported: 2 });
  });

  it('records a failure, steps aside and never throws', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([chatSummary('971500000001@c.us', 1)]);
    db.failRpc.import_history_rows = 'boom';

    const res = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(res.status).toBe('running');
    expect(job(db).status).toBe('running');
    expectSteppedAside(db);
    expect(String(job(db).last_error)).toContain('boom');
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      status: 'pending',
    });
  });

  it('steps aside when the chats cannot be listed, so a newer job runs', async () => {
    const other = { user_id: OWNER, account_id: ACCOUNT, status: 'queued' };
    const db = fakeDb({
      whatsapp_config: [
        configRow(),
        configRow({ id: 'cfg-2', phone_number_id: 'sess-2' }),
      ],
      personal_history_imports: [
        { ...other, config_id: CONFIG, lease_until: null },
        { ...other, config_id: 'cfg-2', lease_until: null },
      ],
    });
    listChatsMock.mockRejectedValueOnce(new OpenWAError('boom', 500));
    listChatsMock.mockResolvedValueOnce([chatSummary('971500000001@c.us', 1)]);
    const opts = { budgetMs: 60_000, ...noPause };

    await runPersonalHistoryImportTick(db.client, opts);
    expect(job(db).status).toBe('listing');
    expectSteppedAside(db);

    const second = await runPersonalHistoryImportTick(db.client, opts);
    expect(second).toMatchObject({ configId: 'cfg-2', status: 'done' });
  });

  it('gives a chat the database keeps refusing up after 3 tries and finishes', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('971500000002@c.us', 2),
      chatSummary('971500000001@c.us', 1),
    ]);
    contactMock.mockImplementation(async (_a, _o, phone) => {
      if (phone === '971500000002') throw new Error('invalid text');
      return { contact: { id: `contact-${phone}` }, wasCreated: true };
    });
    for (const attempts of [1, 2, 3]) {
      await runPersonalHistoryImportTick(db.client, {
        budgetMs: 60_000,
        ...noPause,
      });
      expect(chatRow(db, '971500000002@c.us')).toMatchObject({ attempts });
      if (attempts < 3) job(db).lease_until = null;
    }
    expect(chatRow(db, '971500000002@c.us')).toMatchObject({
      status: 'failed',
    });
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({ status: 'done' });
    expect(job(db)).toMatchObject({ status: 'done', chats_done: 2 });
  });

  it('stores no character Postgres refuses', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('971500000001@c.us', 1, { name: 'A\u0000b' }),
    ]);
    historyMock.mockResolvedValueOnce([msg({ body: 'h\u0000i' })]);
    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(chatRow(db, '971500000001@c.us')?.name).toBe('Ab');
    const sent = db.rpcCalls.find((c) => c.name === 'import_history_rows');
    expect((sent?.args.p_rows as Row[])[0].content_text).toBe('hi');
  });

  it('stops on a session-level refusal without spending attempts', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([chatSummary('971500000001@c.us', 1)]);
    historyMock.mockRejectedValueOnce(new OpenWAError('not ready', 409));
    sessionMock.mockRejectedValueOnce(new OpenWAError('not ready', 409));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      status: 'pending',
    });
    expect(chatRow(db, '971500000001@c.us')?.attempts).toBeUndefined();
    expect(job(db).status).toBe('running');
    expectSteppedAside(db);
  });

  it('fails one bad chat on a per-chat 4xx and imports the next in the same tick', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('971500000002@c.us', 2),
      chatSummary('971500000001@c.us', 1),
    ]);
    historyMock.mockImplementation(async ({ chatId }) => {
      if (chatId === '971500000002@c.us') {
        throw new OpenWAError('bad chat', 400, { route: 'message' });
      }
      return [msg({ id: `${chatId}-1`, body: 'hi' })];
    });

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 600_000,
      ...noPause,
    });

    expect(chatRow(db, '971500000002@c.us')).toMatchObject({
      status: 'failed',
      attempts: 1,
    });
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({ status: 'done' });
    expect(job(db)).toMatchObject({ status: 'done' });
  });

  it('does not stall on a per-chat 4xx from the @lid phone lookup', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('abc@lid', 2),
      chatSummary('971500000001@c.us', 1),
    ]);
    phoneMock.mockRejectedValueOnce(new OpenWAError('bad', 400));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 600_000,
      ...noPause,
    });

    expect(chatRow(db, 'abc@lid')).toMatchObject({ status: 'failed' });
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({ status: 'done' });
  });

  it('does nothing when no job is claimable', async () => {
    const db = fakeDb({ whatsapp_config: [] });
    const res = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(res).toMatchObject({ enqueued: 0, configId: null });
  });

  it('survives a failed claim', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    db.failRpc.claim_personal_history_import = 'down';
    await expect(
      runPersonalHistoryImportTick(db.client, { budgetMs: 60_000, ...noPause })
    ).resolves.toMatchObject({ configId: null });
  });
});

// ============================================================
// The media phase (378)
// ============================================================

describe('runPersonalHistoryImportTick: media phase', () => {
  const CREATED = '2026-11-11T10:00:00.000Z';

  /** A job whose text phase is over, with these imported chats. */
  function finishedText(
    chats: Row[],
    jobOver: Row = {},
    opts: { pre378?: boolean; configs?: Row[] } = {}
  ) {
    return fakeDb(
      {
        whatsapp_config: opts.configs ?? [configRow()],
        personal_history_imports: [
          {
            config_id: CONFIG,
            account_id: ACCOUNT,
            user_id: OWNER,
            status: 'running',
            chats_total: chats.length,
            chats_done: chats.length,
            messages_imported: 10,
            lease_until: null,
            created_at: CREATED,
            ...jobOver,
          },
        ],
        personal_history_import_chats: chats.map((c, i) => ({
          config_id: CONFIG,
          status: 'done',
          messages_imported: 5,
          chat_ts: `2026-11-0${9 - i}T00:00:00.000Z`,
          ...c,
        })),
      },
      { pre378: opts.pre378 }
    );
  }

  const recovered = (placeholders: number, n: number) => ({
    placeholders,
    recovered: n,
    unavailable: placeholders - n,
  });

  it('runs after the text phase, storing each chat conversation and outcome', async () => {
    const db = fakeDb({
      whatsapp_config: [configRow()],
      personal_history_imports: [
        {
          config_id: CONFIG,
          account_id: ACCOUNT,
          user_id: OWNER,
          status: 'queued',
          lease_until: null,
          created_at: CREATED,
        },
      ],
    });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('971500000001@c.us', 200),
      chatSummary('971500000002@c.us', 100),
    ]);
    recoverMock.mockImplementation(async ({ chatId }) =>
      chatId === '971500000001@c.us' ? recovered(3, 2) : recovered(0, 0)
    );

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    // Every text read before the first media call.
    const lastRead = Math.max(...historyMock.mock.invocationCallOrder);
    expect(Math.min(...recoverMock.mock.invocationCallOrder)).toBeGreaterThan(
      lastRead
    );
    expect(recoverMock.mock.calls.map((c) => c[0].chatId)).toEqual([
      '971500000001@c.us',
      '971500000002@c.us',
    ]);
    expect(recoverMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: expect.objectContaining({ id: CONFIG }),
        conversationId: 'conv-contact-971500000001',
        liveSince: CREATED,
        timeoutMs: 40_000,
      })
    );
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      status: 'done',
      conversation_id: 'conv-contact-971500000001',
      media_status: 'done',
      media_recovered: 2,
    });
    expect(chatRow(db, '971500000002@c.us')).toMatchObject({
      conversation_id: 'conv-contact-971500000002',
      media_status: 'none',
    });
    expect(job(db)).toMatchObject({ status: 'done', lease_until: null });
    expect(job(db).finished_at).toBeTruthy();
  });

  it('stores no conversation for a chat with nothing imported, and skips it', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    listChatsMock.mockResolvedValueOnce([chatSummary('971500000001@c.us', 1)]);
    historyMock.mockResolvedValueOnce([msg({ type: 'revoked' })]);

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      status: 'done',
      messages_imported: 0,
      conversation_id: null,
      media_status: null,
    });
    expect(recoverMock).not.toHaveBeenCalled();
    expect(job(db).status).toBe('done');
  });

  it('finds the conversation of an older chat read-only, and creates nothing', async () => {
    const db = finishedText([
      { chat_id: '971500000001@c.us' },
      { chat_id: '555@lid' },
      { chat_id: '971500000003@c.us' },
    ]);
    db.tables.conversations = [
      {
        id: 'conv-other-owner',
        account_id: ACCOUNT,
        contact_id: 'ct-1',
        personal_owner_id: 'u-2',
        created_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 'conv-newer',
        account_id: ACCOUNT,
        contact_id: 'ct-1',
        personal_owner_id: OWNER,
        created_at: '2026-03-01T00:00:00Z',
      },
      {
        id: 'conv-old',
        account_id: ACCOUNT,
        contact_id: 'ct-1',
        personal_owner_id: OWNER,
        created_at: '2026-02-01T00:00:00Z',
      },
    ];
    phoneMock.mockResolvedValueOnce('971500000002');
    // 971500000002 has a contact but no personal chat of the owner;
    // 971500000003 has no contact at all.
    existingContactMock.mockImplementation(async (_db, _acc, phone) =>
      phone === '971500000001'
        ? ({ id: 'ct-1' } as never)
        : phone === '971500000002'
          ? ({ id: 'ct-2' } as never)
          : null
    );
    recoverMock.mockResolvedValue(recovered(4, 4));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(existingContactMock).toHaveBeenCalledWith(
      db.client,
      ACCOUNT,
      '971500000001'
    );
    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(recoverMock.mock.calls[0][0]).toMatchObject({
      chatId: '971500000001@c.us',
      conversationId: 'conv-old',
    });
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      media_status: 'done',
      media_recovered: 4,
      conversation_id: 'conv-old',
    });
    expect(chatRow(db, '555@lid')).toMatchObject({ media_status: 'none' });
    expect(chatRow(db, '971500000003@c.us')).toMatchObject({
      media_status: 'none',
      conversation_id: null,
    });
    expect(contactMock).not.toHaveBeenCalled();
    expect(chatMock).not.toHaveBeenCalled();
    expect(db.tables.conversations).toHaveLength(3);
    expect(job(db).status).toBe('done');
  });

  it('reopens a finished job with media-pending chats, only on a connected number', async () => {
    const finished = (configId: string) => ({
      config_id: configId,
      account_id: ACCOUNT,
      user_id: OWNER,
      status: 'done',
      finished_at: 'before',
      lease_until: null,
      created_at: CREATED,
    });
    const pendingChat = (configId: string, chatId: string) => ({
      config_id: configId,
      chat_id: chatId,
      status: 'done',
      messages_imported: 3,
      conversation_id: `conv-${configId}`,
    });
    const db = fakeDb({
      whatsapp_config: [
        configRow(),
        configRow({ id: 'cfg-off', status: 'disconnected' }),
        configRow({ id: 'cfg-clear' }),
      ],
      personal_history_imports: [
        finished(CONFIG),
        finished('cfg-off'),
        finished('cfg-clear'),
      ],
      personal_history_import_chats: [
        pendingChat(CONFIG, '971500000001@c.us'),
        pendingChat('cfg-off', '971500000002@c.us'),
        {
          ...pendingChat('cfg-clear', '971500000003@c.us'),
          media_status: 'done',
        },
        {
          ...pendingChat('cfg-clear', '971500000004@c.us'),
          messages_imported: 0,
        },
        {
          ...pendingChat('cfg-clear', '971500000005@c.us'),
          media_attempts: 4,
        },
        {
          ...pendingChat('cfg-clear', '971500000006@c.us'),
          media_status: 'failed',
          media_attempts: 4,
        },
        {
          ...pendingChat('cfg-clear', '971500000007@c.us'),
          media_status: 'none',
        },
      ],
    });
    recoverMock.mockResolvedValue(recovered(2, 2));

    const res = await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(res).toMatchObject({ configId: CONFIG, status: 'done' });
    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(recoverMock.mock.calls[0][0]).toMatchObject({
      chatId: '971500000001@c.us',
      conversationId: `conv-${CONFIG}`,
    });
    const jobOf = (id: string) =>
      db.tables.personal_history_imports.find((j) => j.config_id === id)!;
    expect(jobOf(CONFIG).finished_at).not.toBe('before');
    expect(jobOf('cfg-off')).toMatchObject({
      status: 'done',
      finished_at: 'before',
    });
    expect(jobOf('cfg-clear')).toMatchObject({
      status: 'done',
      finished_at: 'before',
    });
    // No text history is read again.
    expect(listChatsMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();

    // Linked again: its job reopens on the next tick.
    db.tables.whatsapp_config[1].status = 'connected';
    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(recoverMock).toHaveBeenCalledTimes(2);
    expect(recoverMock.mock.calls[1][0].chatId).toBe('971500000002@c.us');
    expect(jobOf('cfg-off').status).toBe('done');
    expect(jobOf('cfg-off').finished_at).not.toBe('before');
  });

  it('before 378: imports and finishes as before, logging once per tick', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] }, { pre378: true });
    listChatsMock.mockResolvedValueOnce([
      chatSummary('971500000001@c.us', 200),
      chatSummary('971500000002@c.us', 100),
    ]);
    const logged = () =>
      vi
        .mocked(console.error)
        .mock.calls.filter((c) => String(c[0]).includes('378')).length;

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(job(db)).toMatchObject({
      status: 'done',
      chats_done: 2,
      messages_imported: 4,
      lease_until: null,
      last_error: null,
    });
    for (const id of ['971500000001@c.us', '971500000002@c.us']) {
      expect(chatRow(db, id)).toMatchObject({
        status: 'done',
        messages_imported: 2,
      });
      expect(chatRow(db, id)).not.toHaveProperty('conversation_id');
    }
    expect(recoverMock).not.toHaveBeenCalled();
    // The first chat's write found the column missing; the second wrote
    // without it and the media phase never ran.
    expect(db.undefinedColumnCalls).toEqual(['update PGRST204']);
    expect(logged()).toBe(1);

    // A later tick: the reopen check finds the column missing too.
    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(job(db).status).toBe('done');
    expect(db.undefinedColumnCalls).toEqual([
      'update PGRST204',
      'select 42703',
    ]);
    expect(logged()).toBe(2);
    expect(recoverMock).not.toHaveBeenCalled();
  });

  it('before 378: a job already in its last step finishes as before', async () => {
    const db = finishedText(
      [{ chat_id: '971500000001@c.us' }],
      {},
      {
        pre378: true,
      }
    );

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(job(db)).toMatchObject({ status: 'done', lease_until: null });
    expect(job(db).finished_at).toBeTruthy();
    expect(recoverMock).not.toHaveBeenCalled();
  });

  it('counts a retryable failure and leaves the rest to a later tick', async () => {
    const db = finishedText([
      { chat_id: '971500000001@c.us', conversation_id: 'conv-1' },
      { chat_id: '971500000002@c.us', conversation_id: 'conv-2' },
    ]);
    recoverMock.mockRejectedValueOnce(
      new OpenWAError('OpenWA request failed: timeout', 503)
    );

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      media_status: null,
      media_attempts: 1,
    });
    expect(chatRow(db, '971500000002@c.us')).toMatchObject({
      media_status: null,
      media_attempts: 0,
    });
    // Still open, and claimable again at once.
    expect(job(db)).toMatchObject({ status: 'running', lease_until: null });
  });

  it('fails a chat on its last retryable attempt, or on a non-retryable error, and goes on', async () => {
    const db = finishedText([
      {
        chat_id: '971500000001@c.us',
        conversation_id: 'conv-1',
        media_attempts: 3,
      },
      { chat_id: '971500000002@c.us', conversation_id: 'conv-2' },
      { chat_id: '971500000003@c.us', conversation_id: 'conv-3' },
    ]);
    recoverMock
      .mockRejectedValueOnce(new MediaRecoveryReadError('read failed'))
      .mockRejectedValueOnce(new Error('a bug'))
      .mockResolvedValueOnce(recovered(1, 1));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      media_status: 'failed',
      media_attempts: 4,
    });
    // Non-retryable: terminal at once, every try spent.
    expect(chatRow(db, '971500000002@c.us')).toMatchObject({
      media_status: 'failed',
      media_attempts: 4,
    });
    expect(chatRow(db, '971500000003@c.us')).toMatchObject({
      media_status: 'done',
      media_recovered: 1,
    });
    expect(job(db).status).toBe('done');
  });

  it('steps the history window down per attempt (100, 100, 40, 15), then fails the chat for good', async () => {
    const db = finishedText([
      { chat_id: '971500000001@c.us', conversation_id: 'conv-1' },
    ]);
    recoverMock.mockRejectedValue(
      new OpenWAError('OpenWA request failed: timeout', 503)
    );

    for (let tick = 0; tick < 5; tick++) {
      await runPersonalHistoryImportTick(db.client, {
        budgetMs: 60_000,
        ...noPause,
      });
    }

    expect(recoverMock.mock.calls.map((c) => c[0].historyLimit)).toEqual([
      100, 100, 40, 15,
    ]);
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      media_status: 'failed',
      media_attempts: 4,
    });
    expect(job(db).status).toBe('done');
  });

  it('gives a chat failed after 3 timeouts one more try with 15, never a terminal one', async () => {
    const db = finishedText([
      {
        chat_id: '971500000001@c.us',
        conversation_id: 'conv-1',
        media_status: 'failed',
        media_attempts: 3,
      },
      {
        chat_id: '971500000002@c.us',
        conversation_id: 'conv-2',
        media_status: 'failed',
        media_attempts: 4,
      },
    ]);
    recoverMock.mockResolvedValue(recovered(5, 5));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(recoverMock.mock.calls[0][0]).toMatchObject({
      chatId: '971500000001@c.us',
      historyLimit: 15,
    });
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      media_status: 'done',
      media_recovered: 5,
    });
    expect(chatRow(db, '971500000002@c.us')).toMatchObject({
      media_status: 'failed',
      media_attempts: 4,
    });
    expect(job(db).status).toBe('done');
  });

  it('reopens a finished job whose only owed chat failed with tries left', async () => {
    const finished = (configId: string) => ({
      config_id: configId,
      account_id: ACCOUNT,
      user_id: OWNER,
      status: 'done',
      finished_at: 'before',
      lease_until: null,
      created_at: CREATED,
    });
    const failedChat = (
      configId: string,
      chatId: string,
      attempts: number
    ) => ({
      config_id: configId,
      chat_id: chatId,
      status: 'done',
      messages_imported: 3,
      conversation_id: `conv-${configId}`,
      media_status: 'failed',
      media_attempts: attempts,
    });
    const db = fakeDb({
      whatsapp_config: [configRow(), configRow({ id: 'cfg-spent' })],
      personal_history_imports: [finished(CONFIG), finished('cfg-spent')],
      personal_history_import_chats: [
        failedChat(CONFIG, '971500000001@c.us', 3),
        failedChat('cfg-spent', '971500000002@c.us', 4),
      ],
    });
    recoverMock.mockResolvedValue(recovered(2, 2));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(recoverMock.mock.calls[0][0]).toMatchObject({
      chatId: '971500000001@c.us',
      historyLimit: 15,
    });
    const jobOf = (id: string) =>
      db.tables.personal_history_imports.find((j) => j.config_id === id)!;
    expect(jobOf(CONFIG).status).toBe('done');
    expect(jobOf(CONFIG).finished_at).not.toBe('before');
    expect(jobOf('cfg-spent')).toMatchObject({
      status: 'done',
      finished_at: 'before',
    });
  });

  it.each([
    ['the number is down', 'unauthorized', 401],
    ['the gateway takes no more', 'ThrottlerException: Too Many Requests', 429],
  ])('stops and steps aside when %s, spending no attempt', async (...why) => {
    const [, words, status] = why;
    const db = finishedText([
      { chat_id: '971500000001@c.us', conversation_id: 'conv-1' },
    ]);
    recoverMock.mockRejectedValueOnce(new OpenWAError(words, status));

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      media_status: null,
      media_attempts: 0,
    });
    expect(job(db).status).toBe('running');
    expect(job(db).last_error).toContain(words);
    expectSteppedAside(db);
  });

  it('pauses on a disconnected number without touching the gateway', async () => {
    const db = finishedText(
      [{ chat_id: '971500000001@c.us', conversation_id: 'conv-1' }],
      {},
      { configs: [configRow({ status: 'disconnected' })] }
    );

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });

    expect(job(db).status).toBe('paused');
    expect(recoverMock).not.toHaveBeenCalled();
  });

  it('leaves a chat the deadline cut short pending, spending no attempt, and ends the phase', async () => {
    const db = finishedText([
      {
        chat_id: '971500000001@c.us',
        conversation_id: 'conv-1',
        media_recovered: 3,
      },
      { chat_id: '971500000002@c.us', conversation_id: 'conv-2' },
    ]);
    recoverMock.mockResolvedValueOnce({ ...recovered(10, 4), partial: true });
    const now = () => 1_000;

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 40_000,
      now,
      ...noPause,
    });

    expect(recoverMock).toHaveBeenCalledTimes(1);
    expect(recoverMock.mock.calls[0][0]).toMatchObject({
      deadline: 41_000,
      now,
    });
    expect(chatRow(db, '971500000001@c.us')).toMatchObject({
      media_status: null,
      media_attempts: 0,
      media_recovered: 7,
      conversation_id: 'conv-1',
    });
    expect(chatRow(db, '971500000002@c.us')).toMatchObject({
      media_status: null,
      media_attempts: 0,
    });
    expect(job(db)).toMatchObject({ status: 'running', lease_until: null });
    expect(job(db).finished_at).toBeUndefined();
  });

  it('pauses between chats and stops when the budget is spent', async () => {
    const db = finishedText([
      { chat_id: '971500000001@c.us', conversation_id: 'conv-1' },
      { chat_id: '971500000002@c.us', conversation_id: 'conv-2' },
      { chat_id: '971500000003@c.us', conversation_id: 'conv-3' },
    ]);
    let t = 0;
    recoverMock.mockImplementation(async () => {
      t += 20_000;
      return recovered(1, 1);
    });
    const sleep = vi.fn(async () => {});

    await runPersonalHistoryImportTick(db.client, {
      budgetMs: 45_000,
      now: () => t,
      pauseMs: 1_000,
      sleep,
    });

    expect(recoverMock).toHaveBeenCalledTimes(2);
    expect(recoverMock.mock.calls.map((c) => c[0].timeoutMs)).toEqual([
      40_000, 20_000,
    ]);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(1_000);
    expect(chatRow(db, '971500000003@c.us')).toMatchObject({
      media_status: null,
    });
    expect(job(db)).toMatchObject({ status: 'running', lease_until: null });
    expect(job(db).finished_at).toBeUndefined();
  });
});
