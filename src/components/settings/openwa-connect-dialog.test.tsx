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
import {
  OPENWA_NO_CODE,
  OPENWA_SLOW_START_MS,
  PHONE_ALREADY_CONNECTED,
} from '@/lib/whatsapp/openwa-connect';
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
const lines = (tree: ReturnType<ReturnType<typeof dialog>>) =>
  findElements(tree, (el) => el.type === 'p' || el.type === 'span').flatMap(
    (el) => el.props.children
  );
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

  it.each([
    ['Scan again', 'n1'],
    ['a new number', null],
  ])(
    'says that it can take a while once a start takes long: %s',
    async (_, relinkConfigId) => {
      vi.useFakeTimers();
      try {
        let answered!: (res: Response) => void;
        vi.stubGlobal(
          'fetch',
          () => new Promise<Response>((resolve) => (answered = resolve))
        );
        const show = dialog(relinkConfigId);
        const tree = show();
        if (!relinkConfigId) (buttons(tree)[1].props.onClick as () => void)();
        show();
        vi.advanceTimersByTime(OPENWA_SLOW_START_MS - 1);
        expect(lines(show())).not.toContain('openwa.slowStart');
        vi.advanceTimersByTime(1);
        expect(lines(show())).toContain('openwa.slowStart');

        // Over once the server has answered, and not there at once when
        // the person tries again.
        answered(new Response('{}', { status: 502 }));
        await vi.advanceTimersByTimeAsync(0);
        show();
        const failed = show();
        expect(lines(failed)).not.toContain('openwa.slowStart');
        (buttons(failed)[1].props.onClick as () => void)();
        show();
        expect(lines(show())).not.toContain('openwa.slowStart');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each([
    ['Scan again', 'n1'],
    ['a new number', null],
  ])(
    'says in its own words that no session showed a code: %s',
    async (_, relinkConfigId) => {
      answer = () => [502, { code: OPENWA_NO_CODE, error: 'English text' }];
      const show = dialog(relinkConfigId);
      if (!relinkConfigId) (buttons(show())[1].props.onClick as () => void)();
      const tree = await settled(show);
      expect(lines(tree)).toContain('openwa.noCode');
      expect(lines(tree)).not.toContain('English text');
      expect(buttons(tree).flatMap((b) => b.props.children)).toContain(
        'openwa.retry'
      );
    }
  );

  it.each([
    ['Scan again', 'n1'],
    ['a new number', null],
  ])(
    'adds that part of a try may be left on the server: %s',
    async (_, relinkConfigId) => {
      answer = () => [502, { code: OPENWA_NO_CODE, leftover: true }];
      const show = dialog(relinkConfigId);
      if (!relinkConfigId) (buttons(show())[1].props.onClick as () => void)();
      expect(lines(await settled(show))).toContain(
        'openwa.noCode openwa.leftover'
      );
      expect(toast.warning).not.toHaveBeenCalled();
    }
  );

  it('adds it to any other failure as well', async () => {
    answer = () => [500, { error: 'It could not be saved.', leftover: true }];
    const show = dialog(null);
    (buttons(show())[1].props.onClick as () => void)();
    expect(lines(await settled(show))).toContain(
      'It could not be saved. openwa.leftover'
    );
  });

  it.each([true, undefined])(
    'says so beside a code to scan too, once: %s',
    async (leftover) => {
      answer = (request) =>
        request === 'GET status'
          ? [200, { status: 'qr_ready', qrCode: 'data:image/png;base64,x' }]
          : [200, { started: true, leftover }];
      await settled(dialog('n1'));
      expect(asked).toContain('GET status');
      expect(vi.mocked(toast.warning).mock.calls).toEqual(
        leftover ? [['openwa.leftover']] : []
      );
    }
  );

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
