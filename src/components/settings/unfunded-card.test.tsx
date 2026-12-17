import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({
  useTranslations: () => (k: string, v?: object) =>
    v ? `${k} ${JSON.stringify(v)}` : k,
  useLocale: () => 'en',
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a1' }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ rpc: h.rpc }),
}));

import { toast } from 'sonner';

import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  UNFUNDED_BLOCKED,
  UNFUNDED_DEFAULTS,
  type FundingMessageStatus,
  type UnfundedCustomer,
  type UnfundedPage,
} from '@/lib/staff-alerts/unfunded';
import { errorMessageKey } from '@/lib/staff-alerts/view';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import type { StaffAlertEditorTemplate } from './staff-alert-editor';
import { UnfundedCard } from './unfunded-card';
import { UnfundedTextDialog } from './unfunded-text-dialog';

const template = (
  name: string,
  body_text: string,
  status = 'APPROVED',
  language = 'en'
) =>
  ({
    id: `${name}-${language}`,
    name,
    language,
    category: 'Utility',
    status,
    body_text,
  }) as unknown as StaffAlertEditorTemplate;
const templates = [
  template('funding_reminder', 'Hi {{1}}, your {{2}} is approved.'),
  template('funding_reminder', '{{1}} {{2}}', 'APPROVED', 'ar'),
  template('one_value', 'Hi {{1}}'),
  template('pending', 'Hi {{1}}, your {{2}}', 'PENDING'),
];
const customer = (n: number, over: Partial<UnfundedCustomer> = {}) =>
  ({
    case_id: `c${n}`,
    ref: null,
    company: `Company ${n}`,
    bank: 'Sample Bank',
    since: '2026-01-01T08:00:00Z',
    route: 'group',
    blocked: null,
    sent: 0,
    last: null,
    ...over,
  }) as UnfundedCustomer;
const page = (over: Partial<UnfundedPage> = {}): UnfundedPage => ({
  settings: null,
  people: [],
  unseen: 0,
  customers: [customer(1), customer(2, { blocked: 'loan' })],
  ...over,
});

const card = () =>
  render(() => UnfundedCard({ templates, timezone: 'Asia/Dubai' }));
const all = (type: unknown) => findElements(card(), (el) => el.type === type);
const button = (label: string, i = 0) =>
  findElements(
    card(),
    (el) =>
      el.type === Button &&
      [el.props.children].flat().some((c) => String(c).startsWith(label))
  )[i];
const call = (fn: unknown, ...args: unknown[]) =>
  (fn as (...a: unknown[]) => void)(...args);
const saves = () =>
  h.rpc.mock.calls.filter(([name]) => name === 'staff_alert_unfunded_save');
const open = async (p: UnfundedPage) => {
  h.rpc.mockImplementation(async (name: string) => ({
    data: name === 'staff_alert_unfunded_get' ? p : null,
    error: null,
  }));
  card();
  await settle();
};
const confirm = () => all(ConfirmDialog)[0].props;

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  h.rpc.mockReset();
});

describe('UnfundedCard', () => {
  it('shows both switches off before the first save', async () => {
    await open(page());
    expect(all(Switch).map((s) => s.props.checked)).toEqual([false, false]);
    const states = findElements(card(), (el) => 'state' in el.props);
    expect(states.map((s) => s.props.state)).toEqual(['off', 'off']);
  });

  it('turning the customer switch on asks, and saves only after the yes', async () => {
    await open(page());
    call(all(Switch)[1].props.onCheckedChange, true);
    await settle();
    expect(saves()).toHaveLength(0);
    expect(confirm().open).toBe(true);
    expect(confirm().description).toMatch(/^confirm\.body .*"n":1,"day":"/);
    call(confirm().onConfirm);
    await settle();
    expect(saves()).toEqual([
      ['staff_alert_unfunded_save', { p_customer_on: true }],
    ]);
    expect(confirm().open).toBe(false);
    // It fades out with the question still in it.
    expect(confirm().description).toMatch(/^confirm\.body /);
  });

  it('a no saves nothing', async () => {
    await open(page());
    call(all(Switch)[1].props.onCheckedChange, true);
    await settle();
    call(confirm().onOpenChange, false);
    await settle();
    expect(confirm().open).toBe(false);
    expect(saves()).toHaveLength(0);
    expect(all(Switch)[1].props.checked).toBe(false);
  });

  it('a switch changes itself alone, whatever else is on the page', async () => {
    await open(
      page({
        settings: {
          ...UNFUNDED_DEFAULTS,
          customer_on: true,
          staff_text: null,
          customer_text: null,
        },
      })
    );
    // Not saved yet, and no part of what a switch saves.
    call(all(Input)[0].props.onChange, { target: { value: '5' } });
    call(all(Switch)[1].props.onCheckedChange, false);
    await settle();
    call(all(Switch)[0].props.onCheckedChange, true);
    await settle();
    expect(saves().map(([, args]) => args)).toEqual([
      { p_customer_on: false },
      { p_staff_on: true },
    ]);
    expect(all(Input)[0].props.value).toBe(5);
  });

  it('saves what was changed and nothing else, and no number out of range', async () => {
    await open(page());
    const [staffEvery] = all(Input);
    call(staffEvery.props.onChange, { target: { value: '31' } });
    expect(button('save').props.disabled).toBe(true);
    call(staffEvery.props.onChange, { target: { value: '3' } });
    expect(button('save').props.disabled).toBe(false);
    // Changed and put back: another admin may have saved it since.
    call(all(Input)[1].props.onChange, { target: { value: '14' } });
    call(all(Input)[1].props.onChange, { target: { value: '7' } });
    call(button('save').props.onClick);
    await settle();
    expect(saves()[0][1]).toEqual({ p_staff_every_days: 3 });
  });

  it('a template changed while a save runs is saved whole', async () => {
    await open(page());
    const pick = (value: string) =>
      call(all(Select)[0].props.onValueChange, value);
    pick('funding_reminder|en');
    let answer: (value: unknown) => void = () => {};
    const settings = {
      ...UNFUNDED_DEFAULTS,
      template_name: 'funding_reminder',
      template_language: 'en',
      staff_text: null,
      customer_text: null,
    };
    h.rpc.mockImplementation((name: string) =>
      name === 'staff_alert_unfunded_save'
        ? new Promise((done) => (answer = done))
        : Promise.resolve({ data: page({ settings }), error: null })
    );
    call(button('save').props.onClick);
    pick('funding_reminder|ar');
    answer({ data: null, error: null });
    await settle();
    call(button('save').props.onClick);
    expect(saves()[1][1]).toEqual({
      p_template_name: 'funding_reminder',
      p_template_language: 'ar',
    });
  });

  it('says when it cannot be read, and tries again', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'x' } });
    card();
    await settle();
    expect(all(Switch)).toEqual([]);
    const again = button('retry');
    await open(page());
    call(again.props.onClick);
    card();
    await settle();
    expect(all(Switch)).toHaveLength(2);
  });

  it('a failed save keeps the edit and says so', async () => {
    await open(page());
    call(all(Input)[0].props.onChange, { target: { value: '3' } });
    h.rpc.mockResolvedValue({ data: null, error: { message: 'x' } });
    call(button('save').props.onClick);
    await settle();
    expect(toast.error).toHaveBeenCalledWith('saveFailed');
    expect(all(Input)[0].props.value).toBe(3);
  });

  it('offers only the templates that can carry the message, and None', async () => {
    await open(page());
    expect(all(SelectItem).map((i) => i.props.value)).toEqual([
      '__none__',
      'funding_reminder|en',
      'funding_reminder|ar',
    ]);
  });

  it('lists the first ten cases until "Show all"', async () => {
    await open(
      page({ customers: Array.from({ length: 12 }, (_, i) => customer(i)) })
    );
    const rows = () => findElements(card(), (el) => 'customer' in el.props);
    expect(rows()).toHaveLength(10);
    call(button('list.showAll').props.onClick);
    expect(rows()).toHaveLength(12);
  });

  it('says "no message yet" only where nothing else says more', async () => {
    const last = { date: '2026-01-02', status: 'held', reason: null } as const;
    await open(
      page({
        settings: {
          ...UNFUNDED_DEFAULTS,
          customer_on: true,
          staff_text: null,
          customer_text: null,
        },
        customers: [
          customer(1),
          customer(4, { last }),
          customer(2, { blocked: 'loan' }),
          customer(3, { blocked: 'stopped', sent: 2 }),
        ],
      })
    );
    const lines = findElements(card(), (el) => 'customer' in el.props).map(
      (el) => (el.type as (p: object) => string)(el.props)
    );
    expect(lines).toEqual([
      'route.group · list.sent {"n":0}',
      'route.group · list.last {"day":"Jan 2, 2026","result":"status.held"}',
      'blocked.loan',
      'blocked.stopped · list.sent {"n":2}',
    ]);
  });

  it('opens the editor with the words as they are now', async () => {
    await open(page());
    await open(
      page({
        settings: {
          ...UNFUNDED_DEFAULTS,
          staff_text: null,
          customer_text: 'Changed since',
        },
      })
    );
    call(button('wording.edit', 1).props.onClick);
    await settle();
    expect(all(UnfundedTextDialog)[0].props).toMatchObject({
      which: 'customer',
      saved: 'Changed since',
    });
  });
});

it('every reason and result has a text in the three languages', () => {
  const statuses: Record<FundingMessageStatus, true> = {
    sending: true,
    sent: true,
    unconfirmed: true,
    held: true,
    failed: true,
  };
  for (const { StaffAlerts } of [en, ar, ko]) {
    const { blocked, status } = StaffAlerts.unfunded;
    expect(Object.keys(blocked).sort()).toEqual([...UNFUNDED_BLOCKED].sort());
    for (const key of Object.keys(statuses) as FundingMessageStatus[])
      expect(status[key]).toBeTruthy();
    expect(StaffAlerts.errors.bell_only).toBeTruthy();
  }
  expect(errorMessageKey('bell_only').key).toBe('bell_only');
});
