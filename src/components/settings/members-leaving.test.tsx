import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

// Deactivating somebody hands their chats and customers to their team
// leader (446): what the Members screen says of it, and whom the hand-over
// window offers for the rest.
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => {
  const say = (k: string, v?: object) => (v ? `${k} ${JSON.stringify(v)}` : k);
  const t = Object.assign(say, { rich: (k: string) => k });
  return { useTranslations: () => t, useLocale: () => 'en' };
});
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: { id: 'u1' }, accountRole: 'owner' }),
}));
vi.mock('@/hooks/use-presence', () => ({
  usePresence: () => ({
    getPresence: () => 'offline',
    getRow: () => null,
    now: 0,
  }),
}));
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Select } from '@/components/ui/select';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';
import { MemberHandoverDialog } from './member-handover-dialog';
import { MembersTab } from './members-tab';

const answer = (body: unknown) => ({
  ok: true,
  status: 200,
  clone: () => answer(body),
  json: async () => body,
});
const person = (user_id: string, full_name: string, role: string) => ({
  user_id,
  full_name,
  email: `${user_id}@x.co`,
  avatar_url: null,
  role,
  joined_at: '2026-01-01',
  deactivated_at: null,
});
const COUNTS = { chats: 0, tasks: 0, deals: 0, contacts: 0 };
/** What the person still holds after the deactivation, and its answer. */
let left: object;
let deactivated: object;
const click = (tree: ReactNode, type: unknown, label: string) => {
  const [el] = findElements(
    tree,
    (e) => e.type === type && JSON.stringify(e.props.children).includes(label)
  );
  (el.props.onClick as () => void)();
};

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  left = { counts: COUNTS, keys: [], leader: 'u3' };
  deactivated = { ok: true, active: false, banned: true };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return answer(deactivated);
      if (url.endsWith('/handover')) return answer(left);
      if (url === '/api/account/members')
        return answer({
          members: [
            person('u2', 'Ali', 'agent'),
            person('u3', 'Sara', 'team_leader'),
          ],
        });
      return answer({});
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const deactivateAli = async () => {
  render(MembersTab);
  await settle();
  click(render(MembersTab), DropdownMenuItem, '"deactivate"');
  click(render(MembersTab), Button, 'deactivateBtn');
  await settle();
  const [dialog] = findElements(
    render(MembersTab),
    (e) => e.type === MemberHandoverDialog
  );
  return dialog.props.from as { user_id: string } | null;
};

it('names the team leader who took the chats and customers over', async () => {
  deactivated = {
    ...deactivated,
    handover: { to: 'u3', moved: { ...COUNTS, chats: 3, contacts: 2 } },
  };
  expect(await deactivateAli()).toBeNull();
  expect(vi.mocked(toast.success).mock.calls.map(([said]) => said)).toEqual([
    'deactivatedToast {"name":"Ali"}',
    expect.stringMatching(/^done .*chats.*3.*contacts.*2.*"name":"Sara"/),
  ]);
  expect(toast.warning).not.toHaveBeenCalled();
});

it('says so when they could not be handed over, and offers it', async () => {
  deactivated = { ...deactivated, handoverFailed: true };
  left = { ...left, counts: { ...COUNTS, chats: 3 } };
  expect(await deactivateAli()).toMatchObject({ user_id: 'u2' });
  expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
    'leaderHandoverFailed {"name":"Ali"}'
  );
  expect(toast.success).toHaveBeenCalledTimes(1);
});

it('the hand-over window has their team leader chosen already', async () => {
  left = { ...left, counts: { ...COUNTS, tasks: 1 } };
  const window = MemberHandoverDialog({
    from: {
      user_id: 'u2',
      name: 'Ali',
      role: 'agent',
      deactivated_at: '2026-12-17',
    },
    people: [
      { user_id: 'u4', name: 'Omar', role: 'agent', deactivated_at: null },
      {
        user_id: 'u3',
        name: 'Sara',
        role: 'team_leader',
        deactivated_at: null,
      },
    ],
    onClose: vi.fn(),
    onMoved: vi.fn(),
  });
  const [form] = findElements(window, (e) => 'onMoved' in e.props);
  const Form = () => (form.type as (p: object) => ReactNode)(form.props);
  const chosen = () =>
    findElements(render(Form), (e) => e.type === Select)[0]?.props.value;
  render(Form);
  await settle();
  expect(chosen()).toBe('u3');
});
