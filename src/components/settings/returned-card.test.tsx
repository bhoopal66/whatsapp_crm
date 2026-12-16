import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a1' }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ rpc: h.rpc }),
}));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { ReturnedPage } from '@/lib/staff-alerts/returned';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { ReturnedCard } from './returned-card';
import { WordingDialog } from './wording-dialog';

/** What the database has: a save changes it, a read answers it. */
let page: ReturnedPage;
let broken: string | null;
const saves = () =>
  h.rpc.mock.calls.filter(([name]) => name === 'staff_alert_returned_save');

const card = () => render(() => ReturnedCard());
const flip = () => findElements(card(), (el) => el.type === Switch)[0].props;
const editor = () =>
  findElements(card(), (el) => el.type === WordingDialog)[0]?.props as
    | { saved: string | null; onSave: (own: string | null) => Promise<boolean> }
    | undefined;
const edit = async () => {
  const button = findElements(
    card(),
    (el) =>
      el.type === Button &&
      [el.props.children].flat().includes('wording.edit' as never)
  )[0];
  (button.props.onClick as () => void)();
  await settle();
};

beforeEach(async () => {
  resetHooks();
  vi.clearAllMocks();
  broken = null;
  page = { enabled: false, banner_text: null, people: [], unseen: 0 };
  h.rpc.mockImplementation(
    async (
      name: string,
      change?: { p_enabled?: boolean; p_banner_text?: string }
    ) => {
      if (name === broken) return { data: null, error: { message: 'x' } };
      page = {
        ...page,
        enabled: change?.p_enabled ?? page.enabled,
        banner_text: change?.p_banner_text ?? page.banner_text,
      };
      return { data: page, error: null };
    }
  );
  card();
  await settle();
});

it('says how many cases there are, also those nobody is told about', async () => {
  const says = (key: string) =>
    findElements(card(), (el) => el.props.children === key).length === 1;
  expect([says('none'), says('now'), says('unseen')]).toEqual([
    true,
    false,
    false,
  ]);
  resetHooks();
  page = { ...page, unseen: 1 };
  card();
  await settle();
  expect([says('none'), says('now'), says('unseen')]).toEqual([
    false,
    true,
    true,
  ]);
});

it('the switch saves the switch alone', async () => {
  page = { ...page, banner_text: 'Written by another admin since' };
  (flip().onCheckedChange as (on: boolean) => void)(true);
  await settle();
  expect(saves().map(([, change]) => change)).toEqual([{ p_enabled: true }]);
  expect(flip().checked).toBe(true);
  expect(toast.success).toHaveBeenCalledWith('saved');
});

it('says so when the switch could not be saved, and stays off', async () => {
  broken = 'staff_alert_returned_save';
  (flip().onCheckedChange as (on: boolean) => void)(true);
  await settle();
  expect(toast.error).toHaveBeenCalledWith('saveFailed');
  expect(flip()).toMatchObject({ checked: false, disabled: false });
});

it('edits the words as they are now, and saves them alone', async () => {
  page = { ...page, banner_text: 'Changed since' };
  await edit();
  expect(editor()?.saved).toBe('Changed since');
  expect(await editor()!.onSave('Act on {count}')).toBe(true);
  // None of one's own: the built-in words again.
  expect(await editor()!.onSave(null)).toBe(true);
  expect(saves().map(([, change]) => change)).toEqual([
    { p_banner_text: 'Act on {count}' },
    { p_banner_text: '' },
  ]);
});

it('opens no editor on words it could not read', async () => {
  broken = 'staff_alert_returned_get';
  await edit();
  expect(editor()).toBeUndefined();
  expect(toast.error).toHaveBeenCalledWith('loadFailed');
});
