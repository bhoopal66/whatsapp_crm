import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountId: 'a1' }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ rpc: h.rpc }),
}));

import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  TO_SUBMIT_DEFAULTS,
  type ToSubmitPage,
} from '@/lib/staff-alerts/to-submit';
import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { ToSubmitCard } from './to-submit-card';
import { ToSubmitTextDialog } from './to-submit-text-dialog';

const card = () =>
  render(() => ToSubmitCard({ members: [], onSent: () => {} }));
const page = (coordinator_text: string | null): ToSubmitPage => ({
  settings: { ...TO_SUBMIT_DEFAULTS, coordinator_text, people_text: null },
  people: [],
  over: null,
});
/** "Edit the message" of the first step, the coordinators'. */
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
const editor = () =>
  findElements(card(), (el) => el.type === ToSubmitTextDialog)[0]?.props;

beforeEach(async () => {
  resetHooks();
  vi.clearAllMocks();
  h.rpc.mockReset();
  h.rpc.mockResolvedValueOnce({ data: page(null), error: null });
  card();
  await settle();
});

it('opens the editor with the words as they are now, not as the page was opened', async () => {
  h.rpc.mockResolvedValueOnce({ data: page('Changed since'), error: null });
  await edit();
  expect(editor()).toMatchObject({
    step: 'to_submit_coordinators',
    saved: 'Changed since',
  });
});

it('opens no editor on words it could not read', async () => {
  h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'x' } });
  await edit();
  expect(editor()).toBeUndefined();
  expect(toast.error).toHaveBeenCalledWith('loadFailed');
});
