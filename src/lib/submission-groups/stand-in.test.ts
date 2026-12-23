import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

const m = vi.hoisted(() => ({ loadChannels: vi.fn() }));
vi.mock('@/lib/whatsapp/channels', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/channels')>()),
  loadChannels: m.loadChannels,
}));

import { SLOW_GROUP_PACE } from './pacing';
import { createTurn, standInNumber } from './stand-in';
import { SubmissionGroupStore, type SubmissionGroup } from './store';
import { fakeSupabase, type FakeDb } from './test-db';

const ch = (id: string, over: Partial<WhatsAppChannel> = {}) =>
  ({
    id,
    provider: 'whapi',
    status: 'connected',
    isPrimary: false,
    accountId: 'a',
    ...over,
  }) as WhatsAppChannel;
const DOWN = { status: 'disconnected' };
const group = {
  id: 'g',
  accountId: 'a',
  channelId: 'w1',
  status: 'ACTIVE',
  endedAt: null,
} as SubmissionGroup;

let tables: FakeDb['tables'];
const ask = (failed: string[] = []) => {
  const db = fakeSupabase({ tables }) as unknown as SupabaseClient;
  return standInNumber(
    db,
    new SubmissionGroupStore(db),
    group,
    new Set(failed)
  );
};

beforeEach(() => {
  tables = {
    submission_group_access: [
      {
        group_id: 'g',
        user_id: 'u1',
        label: 'agent',
        removed_at: null,
        added_at: '2026-12-01T00:00:00Z',
      },
    ],
    profiles: [
      { user_id: 'u1', account_id: 'b', account_role: 'owner' },
      { user_id: 'u1', account_id: 'a', account_role: 'agent' },
    ],
    whatsapp_channel_members: [],
  };
  m.loadChannels.mockResolvedValue([ch('w1', DOWN), ch('w2'), ch('w3')]);
});

describe('standInNumber', () => {
  it('names a connected number, never one that failed', async () => {
    expect(await ask()).toBe('w2');
    expect(await ask(['w2'])).toBe('w3');
    expect(await ask(['w2', 'w3'])).toBeNull();
  });

  it('leaves a group whose own number is not down', async () => {
    m.loadChannels.mockResolvedValue([ch('w1'), ch('w2', { isPrimary: true })]);
    expect(await ask()).toBeNull();
  });

  it('only a company phone, and only a connected one', async () => {
    const others = [
      ch('w1', DOWN),
      ch('m1', { provider: 'meta' }),
      ch('own', { provider: 'openwa', isPersonal: true }),
      ch('w2', { ...DOWN, isPrimary: true }),
    ];
    m.loadChannels.mockResolvedValue(others);
    expect(await ask()).toBeNull();
    m.loadChannels.mockResolvedValue([
      ...others,
      ch('o1', { provider: 'openwa' }),
    ]);
    expect(await ask()).toBe('o1');
  });

  it("a number other people hold is theirs, by the agent's role in this workspace", async () => {
    tables.whatsapp_channel_members = [
      { account_id: 'a', config_id: 'w2', user_id: 'u9' },
    ];
    expect(await ask()).toBe('w3');
    tables.profiles[1].account_role = 'admin';
    expect(await ask()).toBe('w2');
  });

  it('nobody filed it, or they left the workspace: it stays', async () => {
    tables.profiles.pop();
    expect(await ask()).toBeNull();
    tables.submission_group_access[0].label = 'coordinator';
    expect(await ask()).toBeNull();
  });
});

describe('createTurn (476)', () => {
  const load = vi.fn();
  const turn = (failed: string[] = []) =>
    createTurn(
      fakeSupabase({
        tables: {},
        rpc: { wa_number_load: load },
      }) as unknown as SupabaseClient,
      'a',
      new Set(failed)
    );
  const HOUR = 3_600_000;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  beforeEach(() => {
    m.loadChannels.mockResolvedValue([
      ch('w1', DOWN),
      ch('w2'),
      ch('o3', { provider: 'openwa' }),
      ch('o4', { provider: 'openwa' }),
      ch('hr'),
    ]);
    load.mockReturnValue({
      on: true,
      numbers: [
        { id: 'w1' },
        { id: 'w2', last_group_at: ago(2 * HOUR), linked_at: ago(900 * HOUR) },
        { id: 'o3', last_group_at: ago(3 * HOUR), linked_at: ago(48 * HOUR) },
        { id: 'o4', linked_at: ago(HOUR) },
      ],
    });
  });

  it('names the connected ones in turn, their common pace, and until when the next one rests', async () => {
    const t = await turn();
    expect(t).toMatchObject({ numbers: ['o3', 'w2'], pace: SLOW_GROUP_PACE });
    const inHours = (t!.restsUntil!.getTime() - Date.now()) / HOUR;
    expect(inHours).toBeCloseTo(23, 2);
  });

  it('never one that failed in this run', async () => {
    expect((await turn(['o3']))?.numbers).toEqual(['w2']);
    // Nobody is left: still in turn, so the group waits for one of them.
    expect(await turn(['w2', 'o3', 'o4'])).toMatchObject({
      numbers: [],
      restsUntil: null,
    });
  });

  it('is nothing while the phones do not share new work, or none takes part', async () => {
    load.mockReturnValue({ on: false, numbers: [] });
    expect(await turn()).toBeNull();
    load.mockReturnValue({ on: true, numbers: [] });
    expect(await turn()).toBeNull();
  });
});
