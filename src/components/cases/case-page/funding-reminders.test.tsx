import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: object) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
  useLocale: () => 'en',
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ rpc: h.rpc }),
}));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  UNFUNDED_BLOCKED,
  type CaseFundingReminders,
} from '@/lib/staff-alerts/unfunded';
import ar from '../../../../messages/ar.json';
import en from '../../../../messages/en.json';
import ko from '../../../../messages/ko.json';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { FundingReminders } from './funding-reminders';

const CASE = 'c-1';
const running: CaseFundingReminders = {
  stopped_at: null,
  can_change: true,
  staff_on: true,
  has_person: true,
  customer_on: true,
  blocked: null,
  sent: 2,
  last: '2026-12-14',
};
let answer: CaseFundingReminders | null;
let refused: { message: string } | null;

const line = () => FundingReminders({ caseId: CASE, refreshKey: 1 });
const buttons = (el: Parameters<typeof findElements>[0]) =>
  findElements(el, (e) => e.type === Button);
const press = (el: Parameters<typeof findElements>[0]) =>
  (buttons(el)[0].props.onClick as () => void)();
const words = (el: Parameters<typeof findElements>[0]) =>
  JSON.stringify(
    findElements(el, (e) => e.type === 'p').map((e) => e.props.children),
    (k, v) => (k === '_owner' ? undefined : v)
  ).replaceAll('\\"', '"');
const stops = () =>
  h.rpc.mock.calls.filter(([name]) => name === 'funding_reminders_stop');

async function shown() {
  render(line);
  await settle();
  return render(line);
}

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  answer = running;
  refused = null;
  h.rpc.mockImplementation(async (name: string) =>
    name === 'funding_reminders'
      ? { data: answer, error: null }
      : { data: null, error: refused }
  );
});

describe('the reminders of an approved case that is not funded', () => {
  it('shows nothing while both automations are off', async () => {
    answer = null;
    expect(await shown()).toBeNull();
  });

  it('shows nothing when the read fails', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'x' } });
    expect(await shown()).toBeNull();
  });

  it('says who is reminded and what the customer got', async () => {
    const text = words(await shown());
    expect(text).toContain('staff ');
    expect(text).toContain('customerSent {"n":2,"day":"Dec 14, 2026"}');
  });

  it('speaks only of the part that is on', async () => {
    answer = { ...running, staff_on: false, sent: 0, last: null };
    let text = words(await shown());
    expect(text).toContain('"customerNone"');
    expect(text).not.toContain('staff');
    resetHooks();
    answer = { ...running, customer_on: false, sent: 0, last: null };
    text = words(await shown());
    expect(text).toContain('"staff"');
    expect(text).not.toContain('customer');
  });

  it('says when nobody is there to be reminded', async () => {
    answer = { ...running, has_person: false };
    expect(words(await shown())).toContain('nobody ');
  });

  it('keeps what the customer got when no more follow', async () => {
    answer = { ...running, blocked: 'max_reached', sent: 8 };
    expect(words(await shown())).toMatch(
      /customerSent .*"n":8.* noMessage\.max_reached/
    );
    resetHooks();
    answer = { ...running, customer_on: false };
    expect(words(await shown())).toContain('customerSent');
  });

  it('says why the customer gets none, in every language', async () => {
    answer = { ...running, blocked: 'loan', sent: 0, last: null };
    const text = words(await shown());
    expect(text).toContain('noMessage.loan');
    expect(text).not.toContain('customerNone');
    const reasons = UNFUNDED_BLOCKED.filter((b) => b !== 'stopped').sort();
    for (const catalogue of [en, ar, ko])
      expect(Object.keys(catalogue.CasePage.funding.noMessage).sort()).toEqual(
        reasons
      );
  });

  it('has no button for somebody who cannot change the case', async () => {
    answer = { ...running, can_change: false };
    const el = await shown();
    expect(words(el)).toContain('staff');
    expect(buttons(el)).toEqual([]);
  });

  it('stops the reminders and reads the new state', async () => {
    const before = await shown();
    expect(buttons(before)[0].props.children).toBe('stop');
    answer = {
      ...running,
      blocked: 'stopped',
      stopped_at: '2026-12-17T08:00:00Z',
    };
    press(before);
    await settle();
    expect(stops()).toEqual([
      ['funding_reminders_stop', { p_case: CASE, p_stop: true }],
    ]);
    render(line);
    await settle();
    const el = render(line);
    expect(words(el)).toContain(
      'stoppedOn {"day":"Dec 17, 2026"} customerSent {"n":2'
    );
    expect(buttons(el)[0].props.children).toBe('start');
    press(el);
    await settle();
    expect(stops()[1][1]).toEqual({ p_case: CASE, p_stop: false });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('says when the change was refused', async () => {
    refused = { message: 'no' };
    press(await shown());
    await settle();
    expect(toast.error).toHaveBeenCalledWith('failed');
  });
});

describe('the words the staff message points to', () => {
  it('names the button as it reads on the case', async () => {
    const { UNFUNDED_STAFF_TEXT } =
      await import('@/lib/staff-alerts/unfunded-message');
    expect(UNFUNDED_STAFF_TEXT).toContain(`"${en.CasePage.funding.stop}"`);
  });
});
