import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WhatsAppChannel } from '@/lib/whatsapp/channels';

const m = vi.hoisted(() => ({ loadChannels: vi.fn() }));
vi.mock('@/lib/whatsapp/channels', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/channels')>()),
  loadChannels: m.loadChannels,
}));

import { standInNumber } from './stand-in';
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
/** How many groups each number was given (466); null: not shared. */
let groups: Record<string, number> | null;
const ask = (failed: string[] = []) => {
  const wa_number_load = () => ({
    on: !!groups,
    numbers: Object.entries(groups ?? {}).map(([id, n]) => ({ id, groups: n })),
  });
  const db = fakeSupabase({
    tables,
    rpc: { wa_number_load },
  }) as unknown as SupabaseClient;
  return standInNumber(
    db,
    new SubmissionGroupStore(db),
    group,
    new Set(failed)
  );
};

beforeEach(() => {
  groups = null;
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

  it('names the one whose turn it is', async () => {
    groups = { w1: 0, w2: 4, w3: 3 };
    expect(await ask()).toBe('w3');
    expect(await ask(['w3'])).toBe('w2');
  });

  it('leaves a group whose own number is not down', async () => {
    m.loadChannels.mockResolvedValue([ch('w1'), ch('w2', { isPrimary: true })]);
    expect(await ask()).toBeNull();
  });

  it('only a Whapi number, and only a connected one', async () => {
    m.loadChannels.mockResolvedValue([
      ch('w1', DOWN),
      ch('o1', { provider: 'openwa' }),
      ch('w2', { ...DOWN, isPrimary: true }),
    ]);
    expect(await ask()).toBeNull();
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
