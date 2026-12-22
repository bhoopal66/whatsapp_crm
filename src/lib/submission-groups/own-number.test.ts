import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenWAError } from '@/lib/whatsapp/openwa-api';

const m = vi.hoisted(() => ({ loadChannels: vi.fn(), getGroup: vi.fn() }));
vi.mock('@/lib/whatsapp/channels', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/channels')>()),
  loadChannels: m.loadChannels,
}));
vi.mock('@/lib/whatsapp/groups', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/groups')>()),
  getGroup: m.getGroup,
}));

import { ownNumberIn, sendingFrom } from './own-number';
import { fakeSupabase, type FakeDb } from './test-db';

const WA = '120363000000000001@g.us';
const group = {
  accountId: 'a',
  channelId: 'host',
  status: 'ACTIVE' as const,
  waGroupId: WA,
};
const own = {
  id: 'own',
  provider: 'openwa',
  status: 'connected',
  isPersonal: true,
  personalUserId: 'kay',
  wabaId: '+971 50 000 0001',
};
const people = (...waIds: string[]) => ({
  id: WA,
  participants: waIds.map((waId) => ({ jid: waId, waId, role: 'member' })),
});
const refusal = (status: number) =>
  new OpenWAError('no', status, { route: 'message' });

let tables: FakeDb['tables'];
const db = () => fakeSupabase({ tables }) as unknown as SupabaseClient;
const copy = (over = {}) => ({
  account_id: 'a',
  channel_id: 'own',
  wa_group_id: WA,
  our_role: 'member',
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  tables = { whatsapp_groups: [], whatsapp_config: [] };
  m.loadChannels.mockResolvedValue([
    { id: 'host', provider: 'whapi', status: 'disconnected' },
    { ...own, id: 'other', personalUserId: 'someone' },
    own,
  ]);
  m.getGroup.mockResolvedValue(people('971500000001', '971500000009'));
});

describe('ownNumberIn', () => {
  const ask = () => ownNumberIn(db(), group, 'kay');

  it("names the person's own linked number when it is in the group", async () => {
    expect(await ask()).toBe('own');
    expect(m.getGroup).toHaveBeenCalledWith({
      channel: own,
      groupId: WA,
      timeoutMs: 5_000,
    });
  });

  it('never a number that is down, or of a colleague, and asks no phone', async () => {
    m.loadChannels.mockResolvedValue([
      { ...own, status: 'disconnected' },
      { ...own, id: 'other', personalUserId: 'someone' },
    ]);
    expect(await ask()).toBeNull();
    expect(m.getGroup).not.toHaveBeenCalled();
  });

  it('not when the phone says it is not in the group, or cannot send', async () => {
    tables.whatsapp_groups = [copy()];
    for (const status of [404, 409]) {
      m.getGroup.mockRejectedValue(refusal(status));
      expect(await ask()).toBeNull();
    }
    // It left: the list is whole and our number is not on it.
    m.getGroup.mockResolvedValue(people('971500000009'));
    expect(await ask()).toBeNull();
  });

  it('counts as in while a hidden member may be us', async () => {
    m.getGroup.mockResolvedValue(people('971500000009', '99990000@lid'));
    expect(await ask()).toBe('own');
  });

  it("goes by the CRM's copy of the group when the phone gives no answer", async () => {
    m.getGroup.mockRejectedValue(refusal(503));
    expect(await ask()).toBeNull();
    tables.whatsapp_groups = [copy({ our_role: 'left' })];
    expect(await ask()).toBeNull();
    tables.whatsapp_groups = [copy({ channel_id: 'other' }), copy()];
    expect(await ask()).toBe('own');
  });
});

describe('sendingFrom', () => {
  const number = (over: Record<string, unknown>) => ({
    account_id: 'a',
    status: 'connected',
    is_personal: false,
    user_id: 'admin',
    ...over,
  });
  const host = number({ id: 'host', status: 'disconnected' });
  const mine = number({ id: 'own', is_personal: true, user_id: 'kay' });
  const ask = (g = group) => sendingFrom(db(), g, 'kay');

  it("says the group's number is down, and whether the own one is known in the group", async () => {
    tables.whatsapp_config = [host, mine];
    expect(await ask()).toEqual({ numberDown: true, ownNumber: false });
    tables.whatsapp_groups = [copy()];
    expect(await ask()).toEqual({ numberDown: true, ownNumber: true });
    tables.whatsapp_config = [
      { ...host, status: 'connected' },
      { ...mine, status: 'disconnected' },
    ];
    expect(await ask()).toEqual({ numberDown: false, ownNumber: false });
    expect(m.getGroup).not.toHaveBeenCalled();
  });

  it('says nothing of a group nobody can write in, or when a read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    tables.whatsapp_config = [host, mine];
    tables.whatsapp_groups = [copy()];
    const nothing = { numberDown: false, ownNumber: false };
    expect(await ask({ ...group, waGroupId: null as never })).toEqual(nothing);
    const broken = {
      from: () => {
        throw new Error('down');
      },
    } as unknown as SupabaseClient;
    expect(await sendingFrom(broken, group, 'kay')).toEqual(nothing);
  });
});
