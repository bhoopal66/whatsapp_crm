import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountRole: 'admin' }),
}));
vi.mock('@/hooks/use-chat-permissions', () => ({
  useChatPermissions: () => ({
    permissions: {
      can: { create_team_channel: true, create_private_channel: true },
    },
  }),
}));
vi.mock('./chat-context', () => ({ useChatWorkspaceContext: () => ({}) }));

import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import type { ChannelWithMembership } from '@/lib/chat';
import { findElements, render, resetHooks } from '@/test/hook-renderer';

import { ChannelSettingsMenu } from './channel-settings';
import { ChannelTypeForm } from './channel-type-form';

let kind: 'team' | 'private';
const all = (type: unknown) =>
  findElements(
    render(() =>
      ChannelSettingsMenu({
        channel: {
          id: 'c1',
          kind,
          name: 'it',
          archivedAt: null,
          membership: { role: 'admin', muted: false },
        } as unknown as ChannelWithMembership,
        name: 'it',
      })
    ),
    (el) => el.type === type
  );

beforeEach(() => {
  resetHooks();
  kind = 'team';
});

it('the change of type closes once the channel has the type, whoever made it', () => {
  const [item] = all(DropdownMenuItem).filter((el) =>
    [el.props.children].flat().includes('type.private.menu')
  );
  (item.props.onClick as () => void)();
  expect(all(ChannelTypeForm)[0].props.to).toBe('private');
  kind = 'private';
  all(ChannelTypeForm);
  expect(all(ChannelTypeForm)).toEqual([]);
});
