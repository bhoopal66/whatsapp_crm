// A personal number's group (388) is read and reply only: every
// management route answers 409 `personal_group_read_only`, admins too,
// before it reaches the number.
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeSupabase, type FakeDb } from '@/lib/groups/test-db';

const mocks = vi.hoisted(() => ({
  getCurrentAccount: vi.fn(),
  channelForGroup: vi.fn(),
  db: null as unknown as FakeDb,
}));

vi.mock('@/lib/groups/submission-ids', () => ({
  submissionGroupIds: async () => new Set<string>(),
}));
vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: mocks.getCurrentAccount,
  requireRole: async () => mocks.getCurrentAccount(),
}));
vi.mock('@/lib/groups/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/groups/server')>()),
  supabaseAdmin: () => fakeSupabase(mocks.db),
  channelForGroup: mocks.channelForGroup,
}));

import * as group from './[id]/route';
import * as icon from './[id]/icon/route';
import * as invite from './[id]/invite/route';
import * as managers from './[id]/managers/route';
import * as participants from './[id]/participants/route';
import * as requests from './[id]/requests/route';
import { POST as deleteGroups } from './delete/route';

const G = '22222222-2222-4222-8222-222222222222';
const params = { params: Promise.resolve({ id: G }) };
const json = (method: string, body: unknown) =>
  new Request('http://x', { method, body: JSON.stringify(body) });
const iconForm = () => {
  const form = new FormData();
  form.set(
    'file',
    new Blob([new Uint8Array(4).fill(7)], { type: 'image/png' }),
    'i'
  );
  return new Request('http://x', { method: 'PUT', body: form });
};

let owner: string | null;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://supabase.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.channelForGroup.mockRejectedValue(new Error('reached the number'));
  owner = 'owner-1';
  mocks.db = {
    tables: {
      whatsapp_groups: [
        {
          id: G,
          account_id: 'acct-1',
          channel_id: 'cfg-1',
          wa_group_id: '120363000000000001@g.us',
          our_role: 'admin',
          settings: {},
          get personal_owner_id() {
            return owner;
          },
        },
      ],
    },
    rpc: { whatsapp_group_can_manage: () => ({ data: true }) },
  };
  mocks.getCurrentAccount.mockImplementation(async () => ({
    supabase: fakeSupabase(mocks.db),
    userId: 'admin-1',
    accountId: 'acct-1',
    role: 'admin',
  }));
});

const cases: [string, () => Promise<Response>][] = [
  [
    'add participants',
    () => participants.POST(json('POST', { phones: ['971501111111'] }), params),
  ],
  [
    'remove participants',
    () =>
      participants.DELETE(json('DELETE', { waIds: ['971501111111'] }), params),
  ],
  [
    'promote participants',
    () =>
      participants.PATCH(
        json('PATCH', { waIds: ['971501111111'], role: 'admin' }),
        params
      ),
  ],
  ['read invite link', () => invite.GET(new Request('http://x'), params)],
  [
    'reset invite link',
    () => invite.POST(json('POST', { action: 'reset' }), params),
  ],
  ['set icon', () => icon.PUT(iconForm(), params)],
  ['remove icon', () => icon.DELETE(json('DELETE', null), params)],
  ['set managers', () => managers.PUT(json('PUT', { userIds: [] }), params)],
  [
    'approve join request',
    () =>
      requests.POST(
        json('POST', { applicant: '971504444444', action: 'approve' }),
        params
      ),
  ],
  ['edit group', () => group.PATCH(json('PATCH', { name: 'New' }), params)],
  ['leave group', () => group.DELETE(json('DELETE', null), params)],
  ['delete groups', () => deleteGroups(json('POST', { ids: [G] }))],
];

describe('personal-number groups are read only (388)', () => {
  it.each(cases)('%s: 409 for an admin', async (_name, call) => {
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('personal_group_read_only');
    expect(mocks.channelForGroup).not.toHaveBeenCalled();
  });

  it.each(cases)('%s: a company group is not refused', async (_name, call) => {
    owner = null;
    const res = await call();
    expect(res.status).not.toBe(409);
  });
});
