import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  members: vi.fn(),
  setKind: vi.fn(),
  reload: vi.fn(),
  done: vi.fn(),
}));
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountRole: 'admin' }),
}));
vi.mock('@/lib/chat', () => ({
  channelMembers: h.members,
  setChannelKind: h.setKind,
}));
vi.mock('./chat-context', () => ({
  useChatWorkspaceContext: () => ({
    sb: 'sb',
    userId: 'me',
    people: ['me', 'ann', 'bob'].map((userId) => ({
      userId,
      fullName: userId,
      role: 'agent',
      deactivated: false,
      listed: true,
    })),
    reloadChannels: h.reload,
  }),
}));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { ChannelWithMembership } from '@/lib/chat';
import { ChatError } from '@/lib/chat/errors';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { ChannelTypeForm } from './channel-type-form';
import { PeoplePicker } from './dm-picker';
import { LoadFailed } from './load-failed';

const channel = { id: 'c1', kind: 'team' } as ChannelWithMembership;
let to: 'team' | 'private';
const tree = () =>
  render(() => ChannelTypeForm({ channel, name: 'it', to, onDone: h.done }));
const all = (type: unknown) => findElements(tree(), (el) => el.type === type);
const props = (type: unknown, at = 0) =>
  all(type)[at].props as Record<string, never>;
const submit = async () => {
  (tree().props as { onSubmit: (e: unknown) => void }).onSubmit({
    preventDefault: () => {},
  });
  await settle();
};
const canSave = () => !props(Button, 1).disabled;
const open = async (type: typeof to) => {
  to = type;
  tree();
  await settle();
};

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  h.members.mockResolvedValue([
    { userId: 'me', role: 'admin' },
    { userId: 'ann', role: 'member' },
  ]);
  h.setKind.mockResolvedValue(undefined);
  h.reload.mockResolvedValue(undefined);
});

describe('to private', () => {
  it('starts with the people in the channel ticked, and sends who is kept', async () => {
    await open('private');
    expect(props(PeoplePicker).picked).toEqual(['ann']);
    (props(PeoplePicker).onChange as (ids: string[]) => void)(['ann', 'bob']);
    await submit();
    expect(h.setKind).toHaveBeenCalledExactlyOnceWith('sb', {
      channelId: 'c1',
      kind: 'private',
      memberIds: ['ann', 'bob'],
      // As in a new private channel: its members write.
      posting: 'everyone',
    });
    expect(h.reload).toHaveBeenCalledOnce();
    expect(h.done).toHaveBeenCalledOnce();
  });

  it('cannot be saved before it knows who is in the channel, nor when that failed', async () => {
    h.members.mockRejectedValueOnce(new Error('offline'));
    to = 'private';
    expect(all(PeoplePicker)).toHaveLength(0);
    expect(canSave()).toBe(false);
    await settle();
    expect(canSave()).toBe(false);
    await submit();
    expect(h.setKind).not.toHaveBeenCalled();
    (props(LoadFailed).onRetry as () => void)();
    await settle();
    expect(props(PeoplePicker).picked).toEqual(['ann']);
    expect(canSave()).toBe(true);
  });

  it('a refusal says why and keeps the form as it was', async () => {
    await open('private');
    (props(PeoplePicker).onChange as (ids: string[]) => void)([]);
    h.setKind.mockRejectedValueOnce(new ChatError('CONFLICT', 'conflict', 'x'));
    await submit();
    expect(toast.error).toHaveBeenCalledWith('errors.conflict');
    expect(h.done).not.toHaveBeenCalled();
    expect(props(PeoplePicker).picked).toEqual([]);
    expect(canSave()).toBe(true);
  });
});

describe('to an announcement channel', () => {
  it('asks for nobody, and starts with only admins writing', async () => {
    await open('team');
    expect(all(PeoplePicker)).toHaveLength(0);
    expect(props(Switch).checked).toBe(true);
    (props(Switch).onCheckedChange as (on: boolean) => void)(false);
    await submit();
    expect(h.setKind).toHaveBeenCalledExactlyOnceWith('sb', {
      channelId: 'c1',
      kind: 'team',
      memberIds: [],
      posting: 'everyone',
    });
  });

  it('is not possible while a bank guest is in the channel', async () => {
    h.members.mockResolvedValue([{ userId: 'gus', role: 'guest' }]);
    await open('team');
    expect(canSave()).toBe(false);
    await submit();
    expect(h.setKind).not.toHaveBeenCalled();
  });
});
