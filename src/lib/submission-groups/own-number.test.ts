import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenWAError } from '@/lib/whatsapp/openwa-api';

const m = vi.hoisted(() => ({ loadChannels: vi.fn(), isInGroup: vi.fn() }));
vi.mock('@/lib/whatsapp/channels', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/channels')>()),
  loadChannels: m.loadChannels,
}));
vi.mock('@/lib/whatsapp/groups', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/groups')>()),
  isInGroup: m.isInGroup,
}));

import { ownNumberIn, sendingFrom } from './own-number';
import { unconfirmedError } from './service';
import { fakeSupabase, type FakeDb } from './test-db';

const WA = '120363000000000001@g.us';
const group = {
  accountId: 'a',
  channelId: 'host',
  status: 'ACTIVE' as const,
  waGroupId: WA,
  waCreateError: null as string | null,
};
const own = {
  id: 'own',
  provider: 'openwa',
  status: 'connected',
  isPersonal: true,
  personalUserId: 'kay',
  wabaId: '+971 50 000 0001',
};
const refusal = (status: number) =>
  new OpenWAError('no', status, { route: 'message' });

let tables: FakeDb['tables'];
/** The numbers that take new work in turn (466); null: they do not. */
let sharing: string[] | null;
const db = () =>
  fakeSupabase({
    tables,
    rpc: {
      wa_number_load: () => ({
        on: !!sharing,
        numbers: (sharing ?? []).map((id) => ({ id })),
      }),
    },
  }) as unknown as SupabaseClient;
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
  sharing = null;
  hosting('disconnected');
  m.isInGroup.mockResolvedValue(true);
});

/** The account's numbers, the hosting one in this state. */
function hosting(status: string) {
  m.loadChannels.mockResolvedValue([
    { id: 'host', provider: 'whapi', status },
    { ...own, id: 'other', personalUserId: 'someone' },
    own,
  ]);
}

describe('ownNumberIn', () => {
  const ask = () => ownNumberIn(db(), group, 'kay');

  it("names the person's own linked number when it is in the group", async () => {
    expect(await ask()).toBe('own');
    expect(m.isInGroup).toHaveBeenCalledWith({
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
    expect(m.isInGroup).not.toHaveBeenCalled();
  });

  it('not when the phone says it is not in the group, or cannot send', async () => {
    tables.whatsapp_groups = [copy()];
    for (const status of [404, 409]) {
      m.isInGroup.mockRejectedValue(refusal(status));
      expect(await ask()).toBeNull();
    }
    m.isInGroup.mockResolvedValue(false);
    expect(await ask()).toBeNull();
  });

  // The hosting number's state, then what the CRM's own copy of the group on
  // that number says: seen there, left, never seen.
  const inEach = async (status: string) => {
    hosting(status);
    const out: (string | null)[] = [];
    for (const rows of [
      [copy({ channel_id: 'other' }), copy()],
      [copy({ our_role: 'left' })],
      [],
    ]) {
      tables.whatsapp_groups = rows;
      out.push(await ask());
    }
    return out;
  };

  it('when the phone hides who is in the group, goes by what the CRM saw', async () => {
    m.isInGroup.mockResolvedValue(null);
    expect(await inEach('connected')).toEqual(['own', null, null]);
    // The hosting number cannot send it: nothing is lost by trying.
    expect(await inEach('disconnected')).toEqual(['own', null, 'own']);
  });

  it('leaves a phone that gives no answer alone while the hosting number can send', async () => {
    m.isInGroup.mockRejectedValue(refusal(503));
    expect(await inEach('connected')).toEqual([null, null, null]);
    expect(await inEach('disconnected')).toEqual(['own', null, null]);
  });
});

describe('sendingFrom', () => {
  const number = (over: Record<string, unknown>) => ({
    account_id: 'a',
    automation_only: false,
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
    const down = { numberDown: true, phoneInGroup: false };
    expect(await ask()).toEqual({ ...down, ownNumber: 'maybe' });
    tables.whatsapp_groups = [copy()];
    expect(await ask()).toEqual({
      ...down,
      phoneInGroup: true,
      ownNumber: 'yes',
    });
    // Only the phone knows whether it is in again.
    tables.whatsapp_groups = [copy({ our_role: 'left' })];
    expect(await ask()).toEqual({ ...down, ownNumber: 'maybe' });
    tables.whatsapp_config = [
      { ...host, status: 'connected' },
      { ...mine, status: 'disconnected' },
    ];
    expect(await ask()).toEqual({
      numberDown: false,
      phoneInGroup: false,
      ownNumber: 'no',
    });
    expect(m.isInGroup).not.toHaveBeenCalled();
  });

  it("knows a colleague's connected phone in the group, not the hosting number's own copy", async () => {
    const colleague = { ...mine, id: 'other', user_id: 'someone' };
    tables.whatsapp_config = [host, colleague];
    tables.whatsapp_groups = [copy({ channel_id: 'host' })];
    const phoneInGroup = async () => (await ask()).phoneInGroup;
    expect(await phoneInGroup()).toBe(false);
    tables.whatsapp_groups.push(copy({ channel_id: 'other' }));
    expect(await phoneInGroup()).toBe(true);
    tables.whatsapp_config = [host, { ...colleague, status: 'disconnected' }];
    expect(await phoneInGroup()).toBe(false);
  });

  it('says that a group not made yet waits for a number that is down', async () => {
    tables.whatsapp_config = [host, mine];
    const waiting = { ...group, waGroupId: null as never };
    const none = { phoneInGroup: false, ownNumber: 'no' };
    expect(await ask(waiting)).toEqual({ numberDown: true, ...none });
    tables.whatsapp_config = [{ ...host, status: 'connected' }, mine];
    expect(await ask(waiting)).toEqual({ numberDown: false, ...none });
  });

  it('one not made yet waits for any phone while they take turns (476)', async () => {
    const waiting = { ...group, waGroupId: null as never };
    const down = async (g: typeof group = waiting) => (await ask(g)).numberDown;
    const shop = number({ id: 'shop' });
    tables.whatsapp_config = [host, shop, mine];
    sharing = ['host', 'shop'];
    expect(await down()).toBe(false);
    // An attempt without an answer: its own number has to be looked through first.
    const waCreateError = unconfirmedError(
      { attempts: 1, at: new Date(0) },
      'timed out'
    );
    expect(await down({ ...waiting, waCreateError })).toBe(true);
    // None of them is connected; the others take no part.
    tables.whatsapp_config = [host, { ...shop, status: 'disconnected' }, mine];
    expect(await down()).toBe(true);
    tables.whatsapp_config = [host, shop, mine];
    sharing = ['host'];
    expect(await down()).toBe(true);
    // A group that exists is on its number, whoever takes turns.
    sharing = ['host', 'shop'];
    expect(await down(group)).toBe(true);
  });

  it('says nothing of an ended group, or when a read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    tables.whatsapp_config = [host, mine];
    tables.whatsapp_groups = [copy()];
    const nothing = {
      numberDown: false,
      phoneInGroup: false,
      ownNumber: 'no',
    };
    expect(await ask({ ...group, status: 'ENDED' as never })).toEqual(nothing);
    const broken = {
      from: () => {
        throw new Error('down');
      },
    } as unknown as SupabaseClient;
    expect(await sendingFrom(broken, group, 'kay')).toEqual(nothing);
  });
});
