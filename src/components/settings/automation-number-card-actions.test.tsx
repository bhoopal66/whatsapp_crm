import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

import { toast } from 'sonner';

import { ConfirmDialog } from '@/components/ui-ext/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import type { AutomationNumberResponse } from '@/lib/staff-alerts/types';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { AutomationNumberCard } from './automation-number-card';
import { OpenWAConnectDialog } from './openwa-connect-dialog';

const info: AutomationNumberResponse = {
  configured: true,
  number: {
    id: 'n1',
    label: 'Robot',
    phone: '971500000009',
    status: 'connected',
    linked: true,
    fallback: false,
    note: null,
  },
};
const allowed = { ...info, number: { ...info.number!, fallback: true } };
const onChange = vi.fn();
const onReload = vi.fn(async () => {});
const fetchMock = vi.fn();

const card = () =>
  render(() => AutomationNumberCard({ info, onChange, onReload }));
const handler = (type: unknown, name: string) =>
  findElements(card(), (el) => el.type === type)[0].props[name] as (
    v?: unknown
  ) => void;
const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('the switch for other company numbers', () => {
  it('shows at once, saves once on a double click', async () => {
    fetchMock.mockResolvedValue(answer(200, allowed));
    const toggle = handler(Switch, 'onCheckedChange');
    toggle(true);
    toggle(true);
    expect(onChange.mock.calls).toEqual([[allowed]]);
    await settle();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/staff-alerts/number');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'PATCH',
      body: '{"fallback":true}',
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('goes back when the save fails', async () => {
    fetchMock.mockResolvedValue(answer(500, { error: 'x' }));
    handler(Switch, 'onCheckedChange')(true);
    await settle();
    expect(onChange.mock.calls).toEqual([[allowed], [info]]);
    expect(toast.error).toHaveBeenCalledWith('saveFailed');
  });
});

it('is read again when the scan dialog changed or left something', () => {
  handler(OpenWAConnectDialog, 'onChanged')();
  expect(onReload).toHaveBeenCalledOnce();
});

describe('removing the number', () => {
  it('takes it off the page, and says when OpenWA did not answer', async () => {
    fetchMock.mockResolvedValue(answer(200, { gatewayCleanup: 'incomplete' }));
    handler(ConfirmDialog, 'onConfirm')();
    await settle();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/staff-alerts/number/n1');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'DELETE' });
    expect(onChange).toHaveBeenCalledWith({ configured: true, number: null });
    expect(toast.warning).toHaveBeenCalledWith('gatewayIncomplete');
  });

  it('takes it off the page when it was removed already', async () => {
    fetchMock.mockResolvedValue(answer(404, { error: 'Not found' }));
    handler(ConfirmDialog, 'onConfirm')();
    await settle();
    expect(onChange).toHaveBeenCalledWith({ configured: true, number: null });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps it when the server refused', async () => {
    fetchMock.mockResolvedValue(answer(500, { error: 'x' }));
    handler(ConfirmDialog, 'onConfirm')();
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('removeFailed');
  });
});
