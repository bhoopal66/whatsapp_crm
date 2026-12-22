import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  question: null as unknown,
  ask: vi.fn(),
  forget: vi.fn(),
  down: vi.fn(),
}));
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${Object.values(values).join(' ')}` : key,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ user: { id: 'u1' }, accountRole: 'agent' }),
}));
vi.mock('@/hooks/use-my-outreach', () => ({ useMyOutreach: () => null }));
vi.mock('@/hooks/use-whatsapp-numbers', () => ({
  forgetNumberLoads: () => h.forget(),
  useAccountNumbers: () => [],
}));
vi.mock('@/components/inbox/switch-number-dialog', () => ({
  SwitchNumberDialog: () => null,
  useSwitchNumber: () => ({
    question: h.question,
    ask: h.ask,
    close: () => {
      h.question = null;
    },
  }),
}));

import { toast } from 'sonner';

import { SwitchNumberDialog } from '@/components/inbox/switch-number-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogDescription } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import type { AccountNumber } from '@/hooks/use-whatsapp-numbers';
import { NO_THREAD } from '@/lib/contacts/contact-thread';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { useContactOutreach } from './contact-outreach';

const number = (id: string, label: string) =>
  ({ id, label, provider: 'openwa' }) as AccountNumber;
const sales = number('n1', 'Sales');
const support = number('n2', 'Support');
const fetchMock = vi.fn();
const answers = (
  status: number,
  body: unknown,
  headers?: Record<string, string>
) =>
  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status, headers })
  );

const screen = () =>
  render(() =>
    useContactOutreach({
      contact: { id: 'c1', phone: '+971500000001' },
      thread: NO_THREAD,
      prediction: { messageChannel: sales, templateChannel: null },
      onNumberDown: h.down,
    })
  );
const one = (type: unknown, at = 0) =>
  findElements(screen().dialogs, (el) => el.type === type)[at].props;
const send = async () => {
  (one(Button, 1).onClick as () => void)();
  await settle();
};
const via = () =>
  (one(DialogDescription).children as unknown[]).filter(Boolean).join('');

beforeEach(async () => {
  resetHooks();
  vi.clearAllMocks();
  fetchMock.mockReset();
  h.question = null;
  vi.stubGlobal('fetch', fetchMock);
  // The viewer's own WhatsApp: none.
  answers(200, null);
  screen().openMessage();
  (one(Textarea).onChange as (e: unknown) => void)({
    target: { value: 'Hello' },
  });
  await settle();
});
afterEach(() => vi.unstubAllGlobals());

it('sends from the number it named, and then asks anew whose turn it is', async () => {
  expect(via()).toContain('Sales');
  answers(200, { success: true });
  await send();
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
    contact_id: 'c1',
    provider: 'openwa',
    start_channel_id: 'n1',
  });
  expect(h.forget).toHaveBeenCalledOnce();
  expect(h.down).not.toHaveBeenCalled();
});

it.each([
  ['the route', 502, undefined],
  // lib/http/passable-status.ts: how the same 502 arrives.
  ['Cloudflare', 503, { 'x-app-status': '502' }],
])(
  'keeps the words when the send is refused, and asks about a dropped number (from %s)',
  async (_from, status, headers) => {
    h.ask.mockReturnValue(true);
    answers(
      status,
      {
        error: 'Not connected',
        retryable: true,
        down_channel_id: 'n1',
        conversation_id: 'v1',
      },
      headers
    );
    await send();
    expect(h.ask.mock.calls[0].slice(0, 2)).toEqual(['v1', 'n1']);
    // Its host reads the numbers again, or it would name that one again.
    expect(h.down).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
    expect(one(Textarea).value).toBe('Hello');
    expect(one(Dialog).open).toBe(true);
  }
);

it('names the number the chat was moved to when the message is refused again', async () => {
  expect(via()).toContain('Sales');
  h.question = { conversationId: 'v1', refused: ['n1'], resend: null };
  const switched = one(SwitchNumberDialog).onSwitched as (
    question: unknown,
    to: AccountNumber
  ) => void;
  answers(403, { error: 'Daily limit reached' });
  switched(h.question, support);
  await settle();
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
    conversation_id: 'v1',
    content_text: 'Hello',
  });
  expect(toast.error).toHaveBeenCalledOnce();
  expect(one(Textarea).value).toBe('Hello');
  expect(via()).toContain('Support');
  expect(via()).not.toContain('Sales');
});
