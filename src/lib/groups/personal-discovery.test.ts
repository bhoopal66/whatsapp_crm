import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fromOpenWASettings } from '@/lib/whatsapp/openwa-groups';

import { persistGroupMessages, type GroupInboundMessage } from './inbound';
import {
  DISCOVERY_RETRY_MS,
  MAX_DISCOVERIES_PER_CALL,
  personalGroupDiscoverer,
  resetGroupDiscovery,
} from './personal-discovery';
import { fakeSupabase, type FakeDb } from './test-db';

const CH = { id: 'cfg-1', accountId: 'acct-1', wabaId: '971500000009' };
const gid = (n: number) => `12036300000000000${n}@g.us`;
const msg = (n: number, id = `m-${n}`): GroupInboundMessage => ({
  id,
  waGroupId: gid(n),
  fromMe: false,
  senderWaId: '971500000001',
  senderName: null,
  type: 'text',
  body: 'hi',
  media: null,
  sentAt: '2026-12-01T08:00:00.000Z',
});
const groupOf = (id: string) => ({
  id,
  name: 'Family',
  description: null,
  participantsCount: 0,
  participants: [],
  createdAt: null,
  createdBy: null,
  iconUrl: null,
  inviteCode: null,
  settings: fromOpenWASettings({}),
  suspended: false,
  terminated: false,
});

let db: FakeDb;
let admin: SupabaseClient;
let t: number;
const fetchGroup = vi.fn();
const creds = vi.fn(() => ({ sessionId: 's-1', apiKey: 'k' }));
const discoverer = () =>
  personalGroupDiscoverer(admin, CH, creds, { fetchGroup, now: () => t });
const persist = (messages: GroupInboundMessage[], personal = true) =>
  persistGroupMessages(
    admin,
    CH,
    messages,
    personal ? { discoverUnknown: discoverer() } : {}
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  resetGroupDiscovery();
  t = 1_000_000;
  db = { tables: { whatsapp_groups: [], whatsapp_group_messages: [] } };
  admin = fakeSupabase(db) as unknown as SupabaseClient;
  fetchGroup.mockImplementation(async (_c, id: string) => groupOf(id));
});

describe('personal-number group discovery (388)', () => {
  it('a personal number learns an unknown group and keeps the message', async () => {
    const out = await persist([msg(1)]);
    expect(fetchGroup).toHaveBeenCalledWith(
      { sessionId: 's-1', apiKey: 'k' },
      gid(1)
    );
    expect(db.tables.whatsapp_groups).toEqual([
      expect.objectContaining({ channel_id: 'cfg-1', wa_group_id: gid(1) }),
    ]);
    expect(out).toMatchObject({ stored: 1, unknownGroup: 0 });
    expect(db.tables.whatsapp_group_messages).toHaveLength(1);
  });

  it('a company number still drops an unknown group’s message', async () => {
    const out = await persist([msg(1)], false);
    expect(fetchGroup).not.toHaveBeenCalled();
    expect(out).toMatchObject({ stored: 0, unknownGroup: 1 });
    expect(db.tables.whatsapp_groups).toEqual([]);
  });

  it('fetches a group at most once per 10 minutes, and drops on failure', async () => {
    fetchGroup.mockRejectedValue(
      Object.assign(new Error('x'), { status: 502 })
    );
    expect(await persist([msg(1)])).toMatchObject({ unknownGroup: 1 });
    expect(await persist([msg(1, 'm-2')])).toMatchObject({ unknownGroup: 1 });
    expect(fetchGroup).toHaveBeenCalledTimes(1);
    // A code only: no text, no number.
    expect(String(vi.mocked(console.warn).mock.calls[0][0])).toMatch(/: 502$/);
    t += DISCOVERY_RETRY_MS;
    fetchGroup.mockImplementation(async (_c, id: string) => groupOf(id));
    expect(await persist([msg(1, 'm-3')])).toMatchObject({ stored: 1 });
    expect(fetchGroup).toHaveBeenCalledTimes(2);
  });

  it('fetches at most MAX_DISCOVERIES_PER_CALL groups per call', async () => {
    const out = await persist([1, 2, 3, 4, 5].map((n) => msg(n)));
    expect(fetchGroup).toHaveBeenCalledTimes(MAX_DISCOVERIES_PER_CALL);
    expect(out).toMatchObject({
      stored: MAX_DISCOVERIES_PER_CALL,
      unknownGroup: 5 - MAX_DISCOVERIES_PER_CALL,
    });
  });

  it('never fetches a deleted (tombstoned) or a submission group', async () => {
    db.tables.whatsapp_group_tombstones = [
      { account_id: 'acct-1', channel_id: 'cfg-1', wa_group_id: gid(1) },
    ];
    db.tables.submission_groups = [
      { account_id: 'acct-1', channel_id: 'cfg-1', wa_group_id: gid(2) },
    ];
    const out = await persist([msg(1), msg(2)]);
    expect(fetchGroup).not.toHaveBeenCalled();
    expect(out).toMatchObject({ stored: 0, unknownGroup: 2 });
  });
});
