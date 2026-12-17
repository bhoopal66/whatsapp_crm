import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mocks = vi.hoisted(() => ({
  getParticipants: vi.fn(),
  loadChannels: vi.fn(),
}));
vi.mock('./whapi-groups-api', () => ({
  createWhapiGroupsApi: () => ({ getParticipants: mocks.getParticipants }),
}));
vi.mock('@/lib/whatsapp/channels', () => ({
  loadChannels: mocks.loadChannels,
}));

import { submissionMentionMembers } from './mention-members';

type Row = Record<string, unknown>;

/** A read-only fake: each table's rows, filtered by eq / in / is null. */
function fakeDb(
  tables: Record<string, Row[]>,
  seen: string[] = [],
  visible: string[] = []
) {
  return {
    rpc: async () => ({ data: visible, error: null }),
    from(table: string) {
      seen.push(table);
      let rows = tables[table] ?? [];
      const q = {
        select: () => q,
        eq: (c: string, v: unknown) => {
          rows = rows.filter((r) => r[c] === v);
          return q;
        },
        in: (c: string, vs: unknown[]) => {
          rows = rows.filter((r) => vs.includes(r[c]));
          return q;
        },
        is: (c: string, v: unknown) => {
          rows = rows.filter((r) => (r[c] ?? null) === v);
          return q;
        },
        then: (ok: (v: { data: Row[]; error: null }) => unknown) =>
          ok({ data: rows, error: null }),
      };
      return q;
    },
  } as unknown as SupabaseClient;
}

const GROUP = { accountId: 'acct-1', channelId: 'ch-1', waGroupId: 'g@g.us' };
const OWN = '971500000009';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadChannels.mockResolvedValue([{ id: 'ch-1', wabaId: `+${OWN}` }]);
  mocks.getParticipants.mockResolvedValue([
    '971500000001',
    '971500000002',
    '971500000003',
    OWN,
    '1234567890123@lid',
  ]);
});

describe('submissionMentionMembers', () => {
  const admin = fakeDb({
    coordinator_phones: [
      { account_id: 'acct-1', phone: '971500000001', user_id: 'u1' },
      { account_id: 'acct-2', phone: '971500000003', user_id: 'u9' },
    ],
    profiles: [
      { account_id: 'acct-1', user_id: 'u1', full_name: 'Ali' },
      { account_id: 'acct-2', user_id: 'u9', full_name: 'Other account' },
    ],
  });
  const contacts = [
    { account_id: 'acct-1', phone_normalized: '971500000002', name: 'Sara' },
  ];
  const rls = fakeDb({ contacts }, [], ['u1']);

  it('names staff and contacts, drops our number and hidden members', async () => {
    const out = await submissionMentionMembers({
      admin,
      rls,
      accountId: 'acct-1',
      group: GROUP,
    });
    expect(out).toEqual([
      { waId: '971500000001', name: 'Ali', kind: 'staff' },
      { waId: '971500000002', name: 'Sara', kind: 'contact' },
      { waId: '971500000003', name: null, kind: null },
    ]);
    expect(mocks.getParticipants).toHaveBeenCalledWith('ch-1', 'g@g.us');
  });

  it('leaves out a staff member the caller may not see (449)', async () => {
    const out = await submissionMentionMembers({
      admin,
      rls: fakeDb({ contacts }, [], []),
      accountId: 'acct-1',
      group: GROUP,
    });
    expect(out?.map((m) => m.waId)).toEqual(['971500000002', '971500000003']);
  });

  it('reads contacts through the caller client, never the admin one', async () => {
    const adminSeen: string[] = [];
    await submissionMentionMembers({
      admin: fakeDb({}, adminSeen),
      rls,
      accountId: 'acct-1',
      group: GROUP,
    });
    expect(adminSeen).not.toContain('contacts');
  });

  it('answers null when WhatsApp no longer has the group', async () => {
    mocks.getParticipants.mockResolvedValue(null);
    expect(
      await submissionMentionMembers({
        admin,
        rls,
        accountId: 'acct-1',
        group: GROUP,
      })
    ).toBeNull();
  });

  it('answers [] for a group with no WhatsApp group yet', async () => {
    expect(
      await submissionMentionMembers({
        admin,
        rls,
        accountId: 'acct-1',
        group: { ...GROUP, waGroupId: null },
      })
    ).toEqual([]);
    expect(mocks.getParticipants).not.toHaveBeenCalled();
  });

  it("refuses another account's group before WhatsApp is asked", async () => {
    await expect(
      submissionMentionMembers({
        admin,
        rls,
        accountId: 'acct-2',
        group: GROUP,
      })
    ).rejects.toThrow('account mismatch');
    expect(mocks.getParticipants).not.toHaveBeenCalled();
  });
});
