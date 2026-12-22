import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  accountId: 'acc-1' as string | null,
  rpc: vi.fn(),
  /** Reads of the rule, with what they filter by. */
  rule: vi.fn(),
}));
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: h.accountId }),
}));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    rpc: h.rpc,
    from: (table: string) => {
      const by: Record<string, unknown> = {};
      const read = {
        select: () => read,
        eq: (column: string, value: unknown) => {
          by[column] = value;
          return read;
        },
        maybeSingle: () => h.rule(table, by),
      };
      return read;
    },
  }),
}));

import { clearClientCache } from '@/lib/client-cache';
import { render, resetHooks, settle } from '@/test/hook-renderer';

import {
  forgetNumberLoads,
  useNewChatStart,
  useNumberLoads,
} from './use-whatsapp-numbers';

const answer = (recent: number) =>
  h.rpc.mockResolvedValueOnce({
    data: { on: true, numbers: [{ id: 'f1', recent }] },
    error: null,
  });
const shown = async (enabled: boolean, key: string) => {
  render(() => useNumberLoads(enabled, key));
  await settle();
  return render(() => useNumberLoads(enabled, key))?.get('f1')?.recent;
};

beforeEach(() => {
  resetHooks();
  clearClientCache();
  h.rpc.mockReset();
  h.rule.mockReset();
});
afterEach(() => vi.useRealTimers());

it('asks for this workspace, and not where no chat may start', async () => {
  expect(await shown(false, 'a')).toBeUndefined();
  expect(h.rpc).not.toHaveBeenCalled();
  answer(3);
  expect(await shown(true, 'a')).toBe(3);
  expect(h.rpc.mock.calls).toEqual([
    ['wa_number_load', { p_account: 'acc-1' }],
  ]);
});

it('asks again for another chat, half a minute later or after one was started', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  answer(1);
  expect(await shown(true, 'a')).toBe(1);
  expect(await shown(true, 'b')).toBe(1);
  expect(h.rpc).toHaveBeenCalledTimes(1);

  vi.setSystemTime(Date.now() + 31_000);
  answer(2);
  expect(await shown(true, 'c')).toBe(2);

  forgetNumberLoads();
  answer(5);
  expect(await shown(true, 'd')).toBe(5);
});

it('a new chat also goes by the rule for the chats staff start', async () => {
  const started = async (key: string) => {
    render(() => useNewChatStart(true, key));
    await settle();
    return render(() => useNewChatStart(true, key));
  };
  answer(3);
  h.rule.mockResolvedValueOnce({ data: { config_id: 'f4' }, error: null });
  const start = await started('a');
  expect(start.ruleId).toBe('f4');
  expect(start.loads?.get('f1')?.recent).toBe(3);
  expect(h.rule.mock.calls).toEqual([
    ['whatsapp_routes', { account_id: 'acc-1', surface: 'inbox' }],
  ]);

  // Read again once the rules changed; not readable is no rule, asked again.
  forgetNumberLoads();
  answer(3);
  h.rule.mockResolvedValueOnce({ data: null, error: { message: 'timeout' } });
  expect((await started('b')).ruleId).toBeNull();
  h.rule.mockResolvedValueOnce({ data: { config_id: 'f2' }, error: null });
  expect((await started('c')).ruleId).toBe('f2');
});
