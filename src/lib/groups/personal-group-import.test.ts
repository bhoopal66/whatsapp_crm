import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { encrypt } from '@/lib/whatsapp/encryption';
import {
  OpenWAError,
  getChatHistory,
  listChats,
  type OpenWAHistoryMessage,
} from '@/lib/whatsapp/openwa-api';
import { getGroup } from '@/lib/whatsapp/openwa-groups';
import { isLiveMember } from '@/lib/whatsapp/personal-owner';

import {
  groupHistoryMessageToRow,
  runPersonalGroupImportTick,
} from './personal-group-import';
import { groupIdsOnChannel, persistGroupSnapshot } from './server';

vi.mock('@/lib/whatsapp/openwa-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/openwa-api')>()),
  listChats: vi.fn(),
  getChatHistory: vi.fn(),
  getSession: vi.fn(),
}));
vi.mock('@/lib/whatsapp/openwa-groups', () => ({ getGroup: vi.fn() }));
vi.mock('@/lib/whatsapp/personal-owner', () => ({ isLiveMember: vi.fn() }));
vi.mock('./server', () => ({
  persistGroupSnapshot: vi.fn(),
  groupIdsOnChannel: vi.fn(),
}));

const ACCOUNT = 'acc-1';
const CONFIG = 'cfg-1';
const OWNER = 'user-owner';
const G1 = '120363000000000001@g.us';
const G2 = '120363000000000002@g.us';

function msg(over: Partial<OpenWAHistoryMessage>): OpenWAHistoryMessage {
  return { id: 'm1', body: '', type: 'text', timestamp: 1700000000, ...over };
}

describe('groupHistoryMessageToRow', () => {
  const ctx = { accountId: ACCOUNT, groupId: 'g-row' };

  it('maps a member text with its author and push name', () => {
    expect(
      groupHistoryMessageToRow(
        msg({
          body: 'hello',
          author: '971500000001@c.us',
          contact: { pushName: 'Sara' },
        }),
        ctx
      )
    ).toEqual({
      account_id: ACCOUNT,
      group_id: 'g-row',
      wa_message_id: 'm1',
      direction: 'in',
      sender_wa_id: '971500000001',
      sender_name: 'Sara',
      type: 'text',
      body: 'hello',
      media: null,
      status: null,
      created_at: new Date(1700000000 * 1000).toISOString(),
      received_at: new Date(1700000000 * 1000).toISOString(),
    });
  });

  // 146: the unread count compares received_at with the reader's marker;
  // a default of now() would show every imported message as unread.
  it('dates arrival as the message itself, not as now', () => {
    const row = groupHistoryMessageToRow(msg({ body: 'old' }), ctx);
    expect(row?.received_at).toBe(row?.created_at);
  });

  it('files an @lid author under its phone, and our own message as sent', () => {
    const row = groupHistoryMessageToRow(
      msg({
        body: 'ok',
        fromMe: true,
        author: '123456789@lid',
        senderPhone: '+971 50 000 0002',
      }),
      ctx
    );
    expect(row).toMatchObject({
      direction: 'out',
      status: 'sent',
      sender_wa_id: '971500000002',
    });
  });

  it('stores media as a text placeholder with no media', () => {
    expect(
      groupHistoryMessageToRow(msg({ type: 'image', body: 'cap' }), ctx)
    ).toMatchObject({ type: 'text', body: '[photo]\ncap', media: null });
  });

  it('drops what has nothing to show, or no timestamp', () => {
    expect(groupHistoryMessageToRow(msg({ type: 'revoked' }), ctx)).toBeNull();
    expect(
      groupHistoryMessageToRow(msg({ body: 'x', timestamp: undefined }), ctx)
    ).toBeNull();
  });
});

// ============================================================
// Fake database
// ============================================================

type Row = Record<string, unknown>;

function fakeDb(tables: Record<string, Row[]>) {
  const seen = new Set<string>();
  function from(table: string) {
    tables[table] ??= [];
    let op: 'select' | 'update' | 'upsert' = 'select';
    let patch: Row = {};
    let upsertRows: Row[] = [];
    let conflict: string[] = [];
    const filters: Array<(r: Row) => boolean> = [];
    let orderBy: string | null = null;
    let max = Infinity;
    const filter = (f: (r: Row) => boolean) => (filters.push(f), b);
    const run = () => {
      const rows = tables[table];
      if (op === 'upsert') {
        const added: Row[] = [];
        for (const r of upsertRows) {
          const key = conflict.map((k) => String(r[k])).join('|');
          const dup =
            table === 'whatsapp_group_messages'
              ? seen.has(key)
              : rows.some((x) => conflict.every((k) => x[k] === r[k]));
          if (dup) continue;
          seen.add(key);
          const row = { attempts: 0, next_limit: 2000, group_id: null, ...r };
          rows.push(table === 'personal_group_import_groups' ? row : { ...r });
          added.push({ id: key });
        }
        return { data: added, error: null };
      }
      const hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === 'update') {
        hit.forEach((r) => Object.assign(r, patch));
        return { data: null, error: null };
      }
      if (orderBy) {
        const col = orderBy;
        hit.sort((a, c) => String(c[col]).localeCompare(String(a[col])));
      }
      return { data: hit.slice(0, max).map((r) => ({ ...r })), error: null };
    };
    const b = {
      select: () => b,
      update: (p: Row) => ((op = 'update'), (patch = p), b),
      upsert: (rows: Row[], o: { onConflict: string }) => {
        op = 'upsert';
        upsertRows = rows;
        conflict = o.onConflict.split(',');
        return b;
      },
      eq: (col: string, v: unknown) => filter((r) => r[col] === v),
      not: (col: string) => filter((r) => r[col] != null),
      order: (col: string) => ((orderBy = col), b),
      limit: (n: number) => ((max = n), b),
      maybeSingle: async () => {
        const { data } = run();
        return { data: ((data ?? []) as Row[])[0] ?? null, error: null };
      },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
        Promise.resolve(run()).then(ok, bad),
    };
    return b;
  }
  async function rpc(name: string) {
    if (name !== 'claim_personal_group_import') throw new Error(name);
    const job = tables.personal_group_imports.find(
      (j) =>
        ['queued', 'listing', 'running', 'paused'].includes(String(j.status)) &&
        (j.lease_until == null ||
          (j.lease_until !== 'leased' &&
            Date.parse(String(j.lease_until)) < Date.now()))
    );
    if (!job) return { data: [], error: null };
    job.lease_until = 'leased';
    return { data: [{ ...job }], error: null };
  }
  return { client: { from, rpc } as unknown as SupabaseClient, tables };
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

const listChatsMock = vi.mocked(listChats);
const historyMock = vi.mocked(getChatHistory);
const getGroupMock = vi.mocked(getGroup);
const persistMock = vi.mocked(persistGroupSnapshot);
const liveMock = vi.mocked(isLiveMember);
const noPause = { pauseMs: 0, sleep: async () => {} };

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  liveMock.mockResolvedValue(true);
  vi.mocked(groupIdsOnChannel).mockResolvedValue(new Set());
  listChatsMock.mockResolvedValue([
    { id: G1, name: 'Old', kind: 'group', isGroup: true, timestamp: 100 },
    { id: G2, name: 'New', kind: 'group', isGroup: true, timestamp: 200 },
    {
      id: '971500000001@c.us',
      name: 'A person',
      kind: 'individual',
      isGroup: false,
      timestamp: 300,
    },
  ]);
  getGroupMock.mockImplementation(
    async (_c, id) =>
      ({
        id,
        name: `name-${id}`,
        participants: [{ jid: '971500000001@c.us', waId: '971500000001' }],
      }) as unknown as Awaited<ReturnType<typeof getGroup>>
  );
  persistMock.mockImplementation(
    async (_a, _c, g) =>
      ({ id: `row-${g.id}` }) as Awaited<
        ReturnType<typeof persistGroupSnapshot>
      >
  );
  historyMock.mockImplementation(async ({ chatId }) => [
    msg({ id: `${chatId}-1`, body: 'hi', author: '971500000001@c.us' }),
    msg({ id: `${chatId}-2`, type: 'voice' }),
    msg({ id: `${chatId}-3`, type: 'revoked' }),
  ]);
});

function groupRow(db: ReturnType<typeof fakeDb>, chatId: string) {
  return db.tables.personal_group_import_groups.find(
    (g) => g.chat_id === chatId
  );
}

describe('runPersonalGroupImportTick', () => {
  it('enqueues, discovers the groups, files them and imports their text', async () => {
    const db = fakeDb({ whatsapp_config: [configRow()] });
    const res = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(res).toMatchObject({
      enqueued: 1,
      configId: CONFIG,
      status: 'done',
      groupsDone: 2,
      messagesImported: 4,
    });
    // Groups only, newest first, each filed with its participants.
    expect(db.tables.personal_group_import_groups).toHaveLength(2);
    expect(persistMock.mock.calls.map((c) => c[2].id)).toEqual([G2, G1]);
    expect(persistMock.mock.calls[0][2].participants).toHaveLength(1);
    expect(historyMock).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: G2, limit: 2000, deep: true })
    );
    expect(groupRow(db, G1)).toMatchObject({
      status: 'done',
      group_id: `row-${G1}`,
      messages_imported: 2,
    });
    const stored = db.tables.whatsapp_group_messages;
    expect(stored.map((m) => m.body)).toContain('[voice note]');
    expect(stored[0]).toMatchObject({
      group_id: `row-${G2}`,
      sender_wa_id: '971500000001',
    });
    const job = db.tables.personal_group_imports[0];
    expect(job).toMatchObject({ status: 'done', groups_total: 2 });
    expect(job.lease_until).toBeNull();
  });

  it('skips a group an admin deleted and a submission group', async () => {
    vi.mocked(groupIdsOnChannel).mockResolvedValue(new Set([G1]));
    persistMock.mockResolvedValue(null);
    const db = fakeDb({ whatsapp_config: [configRow()] });
    await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(groupRow(db, G1)).toMatchObject({
      status: 'skipped',
      last_error: 'submission group',
    });
    expect(groupRow(db, G2)).toMatchObject({
      status: 'skipped',
      last_error: 'deleted by an admin',
    });
    expect(historyMock).not.toHaveBeenCalled();
  });

  it('steps the read limit down after a timeout, then fails after 3 tries', async () => {
    listChatsMock.mockResolvedValue([
      { id: G1, name: 'Old', kind: 'group', isGroup: true, timestamp: 100 },
    ]);
    historyMock.mockRejectedValue(new OpenWAError('timeout', 503));
    const db = fakeDb({ whatsapp_config: [configRow()] });
    await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    // Within one tick the group is retried until it gives up.
    expect(historyMock.mock.calls.map((c) => c[0].limit)).toEqual([
      2000, 500, 100,
    ]);
    expect(groupRow(db, G1)).toMatchObject({ status: 'failed', attempts: 3 });
    // Filed once: a retry keeps the row the group was filed as.
    expect(persistMock).toHaveBeenCalledTimes(1);
    expect(db.tables.personal_group_imports[0].status).toBe('done');
  });

  it('records and logs a failure as a code, never the gateway text', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    listChatsMock.mockRejectedValue(
      new OpenWAError('chat 120363000000000001@g.us not found', 404)
    );
    const db = fakeDb({ whatsapp_config: [configRow()] });
    await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    const job = db.tables.personal_group_imports[0];
    expect(job.last_error).toBe('list chats: openwa_404');
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain('120363');
  });

  it('resumes a group after a stopped tick, once its lease ran out', async () => {
    listChatsMock.mockResolvedValue([
      { id: G1, name: 'Old', kind: 'group', isGroup: true, timestamp: 100 },
    ]);
    persistMock.mockRejectedValueOnce(new Error('guard refused'));
    const db = fakeDb({ whatsapp_config: [configRow()] });
    const first = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(first.status).toBe('running');
    expect(groupRow(db, G1)).toMatchObject({ status: 'pending', attempts: 1 });
    const job = db.tables.personal_group_imports[0];
    // Stepped aside: the lease is held, so nothing is claimed now.
    expect(Date.parse(String(job.lease_until))).toBeGreaterThan(Date.now());
    const held = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(held.configId).toBeNull();
    job.lease_until = new Date(Date.now() - 1000).toISOString();
    const second = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(second.status).toBe('done');
    expect(groupRow(db, G1)).toMatchObject({ status: 'done', attempts: 1 });
    expect(db.tables.whatsapp_group_messages).toHaveLength(2);
  });

  it('stops when the budget is spent and leaves the rest pending', async () => {
    let t = 0;
    historyMock.mockImplementation(async ({ chatId }) => {
      t += 55_000;
      return [msg({ id: `${chatId}-1`, body: 'hi' })];
    });
    const db = fakeDb({ whatsapp_config: [configRow()] });
    const res = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      now: () => 1_000_000 + t,
      ...noPause,
    });
    expect(res.status).toBe('running');
    expect(groupRow(db, G2)?.status).toBe('done');
    expect(groupRow(db, G1)?.status).toBe('pending');
  });

  it('reads nothing of a phone whose owner was deactivated', async () => {
    liveMock.mockResolvedValue(false);
    const db = fakeDb({ whatsapp_config: [configRow()] });
    const res = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(res.status).toBe('paused');
    expect(listChatsMock).not.toHaveBeenCalled();
    expect(historyMock).not.toHaveBeenCalled();
    expect(persistMock).not.toHaveBeenCalled();
  });

  it('pauses a job whose number is disconnected and enqueues no new one', async () => {
    const db = fakeDb({
      whatsapp_config: [configRow({ status: 'disconnected' })],
      personal_group_imports: [
        {
          config_id: CONFIG,
          account_id: ACCOUNT,
          user_id: OWNER,
          status: 'queued',
        },
      ],
    });
    const res = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(res).toMatchObject({ enqueued: 0, status: 'paused' });
    expect(listChatsMock).not.toHaveBeenCalled();
  });

  it('gives the rest of the tick to the next job when a number is down', async () => {
    const NEXT = '5b1f0d8e-4f3c-4d8a-9a51-0c6f2b7e9d10';
    const job = (configId: string) => ({
      config_id: configId,
      account_id: ACCOUNT,
      user_id: OWNER,
      status: 'queued',
    });
    const db = fakeDb({
      whatsapp_config: [
        configRow({ status: 'disconnected' }),
        configRow({ id: NEXT }),
      ],
      personal_group_imports: [job(CONFIG), job(NEXT)],
    });
    const res = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    // The down number waits out its pause; the next one is read now.
    expect(db.tables.personal_group_imports[0]).toMatchObject({
      status: 'paused',
    });
    expect(db.tables.personal_group_imports[0].lease_until).not.toBeNull();
    expect(res).toMatchObject({
      configId: NEXT,
      status: 'done',
      groupsDone: 2,
    });
    expect(listChatsMock).toHaveBeenCalledTimes(1);
  });

  it('never queues a finished job again', async () => {
    const db = fakeDb({
      whatsapp_config: [configRow()],
      personal_group_imports: [
        {
          config_id: CONFIG,
          account_id: ACCOUNT,
          user_id: OWNER,
          status: 'done',
        },
      ],
    });
    const res = await runPersonalGroupImportTick(db.client, {
      budgetMs: 60_000,
      ...noPause,
    });
    expect(res.configId).toBeNull();
    expect(db.tables.personal_group_imports).toHaveLength(1);
    expect(listChatsMock).not.toHaveBeenCalled();
  });
});
