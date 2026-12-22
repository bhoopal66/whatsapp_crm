import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => {
  const t = (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${Object.values(values).join(' ')}` : key;
  return { useTranslations: () => t };
});
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a1' }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/inbox/forward-targets', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recentForwardTargets: async () => [
    { id: 'v1', name: 'Marina', phone: '+971500000001' },
    { id: 'v2', name: 'Falcon', phone: '+971500000002' },
  ],
}));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';
import type { Message } from '@/types';

import { ForwardDialog } from './forward-dialog';

const all = (type: unknown) =>
  findElements(
    render(() =>
      ForwardDialog({
        message: { id: 'm1', content_type: 'text' } as Message,
        authorLabel: 'You',
        sourceConversationId: 'v0',
        onClose: () => {},
      })
    ),
    (el) => el.type === type
  ).map((el) => el.props);

beforeEach(resetHooks);

it('says for each chat why it was not forwarded there', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      results: [
        {
          conversation_id: 'v1',
          ok: false,
          error: 'That number does not seem to be on WhatsApp.',
          not_on_whatsapp: '971500000001',
        },
        { conversation_id: 'v2', ok: false, error: 'Not connected.' },
      ],
    })
  );
  all(Checkbox);
  await settle();
  for (const box of all(Checkbox)) {
    (box.onCheckedChange as (next: boolean) => void)(true);
  }
  (all(Button).at(-1)!.onClick as () => void)();
  await settle();
  expect(vi.mocked(toast.error).mock.calls).toEqual([
    ['failedFor Marina notOnWhatsApp +971 50 000 0001'],
    ['failedFor Falcon Not connected.'],
  ]);
  vi.unstubAllGlobals();
});
