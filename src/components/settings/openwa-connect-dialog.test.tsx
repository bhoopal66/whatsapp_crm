import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { PHONE_ALREADY_CONNECTED } from '@/lib/whatsapp/openwa-connect';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { OpenWAConnectDialog } from './openwa-connect-dialog';

const onChanged = vi.fn();
/** `METHOD last-part-of-the-path` of each request. */
let asked: string[];
let answer: (request: string) => [status: number, body: unknown];

const dialog = (relinkConfigId: string | null) => () =>
  render(() =>
    OpenWAConnectDialog({
      open: true,
      onOpenChange: () => {},
      onChanged,
      relinkConfigId,
    })
  );
/** Renders until the first poll after a start or a create has answered. */
const settled = async (show: ReturnType<typeof dialog>) => {
  for (let i = 0; i < 6; i++) {
    show();
    await settle();
  }
  return show();
};
const buttons = (tree: ReturnType<ReturnType<typeof dialog>>) =>
  findElements(tree, (el) => el.type === Button);
const close = (tree: ReturnType<ReturnType<typeof dialog>>) =>
  (tree.props as { onOpenChange: (open: boolean) => void }).onOpenChange(false);

beforeEach(() => {
  resetHooks();
  vi.clearAllMocks();
  asked = [];
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('fetch', async (url: string, init?: { method?: string }) => {
    const request = `${init?.method ?? 'GET'} ${url.split(/[/?]/).findLast((s) => !!s && !s.includes('='))}`;
    asked.push(request);
    const [status, body] = answer(request);
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('OpenWAConnectDialog', () => {
  it('offers no second try for a refused phone: its number is gone', async () => {
    answer = (request) =>
      request === 'GET status'
        ? [409, { code: PHONE_ALREADY_CONNECTED, error: 'In use' }]
        : [200, {}];
    const tree = await settled(dialog('n1'));
    expect(asked).toContain('GET status');
    expect(buttons(tree).map((b) => b.props.children)).toEqual(['cancel']);
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('keeps Try again for a scan that failed otherwise', async () => {
    answer = (request) =>
      request === 'GET status' ? [200, { status: 'failed' }] : [200, {}];
    const tree = await settled(dialog('n1'));
    expect(buttons(tree).map((b) => b.props.children)).toEqual([
      'cancel',
      'openwa.retry',
    ]);
  });

  it('keeps a number whose phone is linking on close, and has the list read again', async () => {
    answer = (request) =>
      request === 'GET status'
        ? [200, { status: 'authenticating' }]
        : [200, { configId: 'n1' }];
    const show = dialog(null);
    (buttons(show())[1].props.onClick as () => void)();
    const tree = await settled(show);
    expect(tree.type).toBe(Dialog);
    expect(onChanged).not.toHaveBeenCalled();

    close(tree);
    await settle();
    expect(asked.some((r) => r.startsWith('DELETE'))).toBe(false);
    expect(toast.info).toHaveBeenCalledWith('openwa.leftLinking');
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('has the list read again after a closed "Scan again" too', async () => {
    answer = (request) =>
      request === 'GET status'
        ? [200, { status: 'authenticating' }]
        : [200, {}];
    close(await settled(dialog('n1')));
    expect(asked.some((r) => r.startsWith('DELETE'))).toBe(false);
    expect(onChanged).toHaveBeenCalledOnce();
  });
});
