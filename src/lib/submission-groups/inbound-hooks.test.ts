import type { SupabaseClient } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ order: [] as string[], queues: vi.fn() }));
vi.mock('@/lib/customer-docs/group-documents', () => ({
  groupDocumentFiler: () => ({
    hook: () => h.order.push('filer.hook'),
    run: async () => void h.order.push('filer.run'),
  }),
}));
vi.mock('@/lib/cases/server', () => ({
  caseSlaInboundHook: () => 'sla',
  caseIntakeQueueFor: () => {
    h.queues();
    return {
      document: () => h.order.push('intake.document'),
      text: () => h.order.push('intake.text'),
      run: async () => void h.order.push('intake.run'),
    };
  },
}));
vi.mock('@/lib/brain/sink', () => ({
  recordGroupCustomerText: async () => void h.order.push('brain'),
}));

import { submissionInboundHooks } from './inbound-hooks';

const all = async (intake: boolean) => {
  const { hooks, run } = submissionInboundHooks({} as SupabaseClient, {
    channel: () => ({}) as never,
    intake,
  });
  hooks.customerDocument({} as never);
  await hooks.customerText({} as never);
  await run();
  return h.order;
};

beforeEach(() => {
  h.order = [];
  h.queues.mockReset();
});

describe('submissionInboundHooks', () => {
  it('collects, then files the documents before the intake reads them', async () => {
    expect(await all(true)).toEqual([
      'filer.hook',
      'intake.document',
      'intake.text',
      'brain',
      'filer.run',
      'intake.run',
    ]);
  });

  it('without the intake, nobody is asked anything; the rest is the same', async () => {
    expect(await all(false)).toEqual(['filer.hook', 'brain', 'filer.run']);
    expect(h.queues).not.toHaveBeenCalled();
  });
});
