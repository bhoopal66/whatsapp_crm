import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement, ReactNode } from 'react';

// The default number's line while the phones share new chats (466): who takes
// part, and what choosing another one saves.
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({
  useTranslations: () => (k: string, v?: Record<string, unknown>) =>
    v ? `${k}:${Object.values(v).join('|')}` : k,
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from 'sonner';

import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { SendingRules } from './sending-rules';

const number = (id: string, over: object = {}) => ({
  id,
  provider: 'openwa',
  label: id.toUpperCase(),
  phone_number_id: id,
  is_primary: false,
  is_personal: false,
  status: 'connected',
  ...over,
});
const route = (surface: string, config_id: string | null = null) => ({
  surface,
  config_id,
  effective_config_id: config_id ?? 'f1',
});
const ALL = ['inbox', 'broadcast', 'automation', 'flow', 'api', 'ai_reply'];

let answer: object;
let numbers: object[];
/** The answer to a save. */
let save: { status: number; body: object };
const saved: unknown[] = [];

beforeEach(() => {
  resetHooks();
  saved.length = 0;
  save = { status: 200, body: { success: true } };
  numbers = [
    number('f1', { provider: 'whapi', is_primary: true }),
    number('f2'),
    number('team', { access_restricted: true }),
    number('hr'),
    number('official', { provider: 'meta' }),
  ];
  answer = {
    routes: ALL.map((job) => route(job)),
    shared: ['f1', 'f2', 'team'],
    ai_numbers: ['f1', 'f2', 'team', 'official'],
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      saved.push(JSON.parse(String(init.body)));
      return {
        ok: save.status < 400,
        status: save.status,
        json: async () => save.body,
      };
    }
    const body =
      url === '/api/whatsapp/channels' ? { channels: numbers } : answer;
    return { ok: true, status: 200, json: async () => body };
  });
});
afterEach(() => vi.unstubAllGlobals());

const view = () =>
  render(() => SendingRules({ onOpenAi: vi.fn(), onOpenSection: vi.fn() }));
const opened = async () => {
  view();
  await settle();
  return view();
};
const withProp = (tree: ReactNode, prop: string, value: unknown) =>
  findElements(tree, (el) => el.props[prop] === value)[0];
/** The line of a job, or of the default number. */
const line = (tree: ReactNode, title: string) =>
  withProp(tree, 'title', title) as ReactElement<{
    body: string;
    chosen: { id: string } | null;
    children: ReactNode;
  }>;
const press = (tree: ReactNode, label: string) => {
  const [button] = findElements(
    tree,
    (el) =>
      typeof el.props.onClick === 'function' &&
      [el.props.children].flat().includes(label)
  );
  (button.props.onClick as () => void)();
};

describe('SendingRules', () => {
  it('names the phones that share, and apart those kept for some people', async () => {
    expect(line(await opened(), 'default.title').props.body).toBe(
      'shared.body shared.names:F1, F2 shared.limited:TEAM'
    );
  });

  it('counts a limited default as before: it did all of the work', async () => {
    numbers[0] = number('f1', {
      provider: 'whapi',
      is_primary: true,
      access_restricted: true,
    });
    expect(line(await opened(), 'default.title').props.body).toBe(
      'shared.body shared.names:F1, F2, TEAM'
    );
  });

  it('one number chosen there ends the sharing; back again saves nothing', async () => {
    const picker = (tree: ReactNode) =>
      line(tree, 'default.title').props.children as ReactElement<{
        value: string;
        onChange: (id: string) => void;
      }>;
    const tree = await opened();
    const shared = picker(tree).props.value;
    picker(tree).props.onChange('f2');
    press(view(), 'save');
    await settle();
    expect(saved).toEqual([
      { routes: {}, share_new_chats: false, primary_config_id: 'f2' },
    ]);
    picker(view()).props.onChange('f2');
    picker(view()).props.onChange(shared);
    expect(
      findElements(view(), (el) => [el.props.children].flat().includes('save'))
    ).toEqual([]);
  });

  it('shows what holds now after a save that went through in part', async () => {
    const picker = (tree: ReactNode) =>
      line(tree, 'default.title').props.children as ReactElement<{
        value: string;
        onChange: (id: string) => void;
      }>;
    const choose = async (body: object) => {
      save = { status: 500, body: { error: 'Not all of it', ...body } };
      picker(await opened()).props.onChange('f2');
      press(view(), 'save');
      // The sharing ended, and f1 is still the default.
      answer = { ...answer, shared: null };
      await settle();
      return picker(view()).props.value;
    };
    // Nothing went through: the choice stays, to be saved again.
    expect(await choose({})).toBe('f2');
    resetHooks();
    answer = { ...answer, shared: ['f1', 'f2', 'team'] };
    expect(await choose({ saved: ['whether the phones share'] })).toBe('f1');
    expect(toast.error).toHaveBeenLastCalledWith('Not all of it');
  });

  it('says that the AI answers on every number, or on which', async () => {
    const said = (tree: ReactNode) =>
      findElements(line(tree, 'jobs.ai_reply.title').props.children, (el) =>
        String(el.props.className).includes('truncate')
      )[0].props.children;
    expect(said(await opened())).toBe('everyNumber');
    resetHooks();
    answer = {
      ...answer,
      routes: ALL.map((job) =>
        route(job, job === 'ai_reply' ? 'official' : null)
      ),
      ai_numbers: null,
    };
    expect(said(await opened())).toBe('OFFICIAL');
  });
});
