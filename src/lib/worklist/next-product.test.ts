import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  NEXT_PRODUCT_LIMIT,
  NEXT_PRODUCT_MIN_DAYS,
  approvedDaysAgo,
  loadNextProductCustomers,
  nextProductHref,
  parseNextProductCustomers,
} from './next-product';
import { filterWaitingChats } from './waiting';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '44444444-4444-4444-8444-444444444444';
const ME = '33333333-3333-4333-8333-333333333333';
const OTHER = '55555555-5555-4555-8555-555555555555';
const CASE1 = '66666666-6666-4666-8666-666666666666';
const CASE2 = '77777777-7777-4777-8777-777777777777';
const NOW = Date.UTC(2026, 11, 1, 12);
const DAY = 86_400_000;

const raw = [
  {
    contact_id: A,
    contact_name: 'Chen Wei',
    conversation_id: C,
    case_id: CASE1,
    case_agent_id: ME,
    product: 'Personal loan',
    bank_name: 'Emirates NBD',
    amount: '50000.00',
    closed_at: new Date(NOW - 40 * DAY).toISOString(),
  },
  {
    contact_id: B,
    contact_phone: '971500000001',
    conversation_id: null,
    case_id: CASE2,
    case_agent_id: OTHER,
    product: null,
    bank_name: null,
    amount: null,
    closed_at: new Date(NOW - 90 * DAY).toISOString(),
  },
];

describe('parseNextProductCustomers', () => {
  it('reads the rows, longest-waiting first', () => {
    const rows = parseNextProductCustomers(raw);
    expect(rows.map((r) => r.contactId)).toEqual([B, A]);
    expect(rows[1]).toMatchObject({
      contactName: 'Chen Wei',
      conversationId: C,
      caseId: CASE1,
      assignedAgentId: ME,
      unassigned: false,
      product: 'Personal loan',
      bankName: 'Emirates NBD',
      amount: 50000,
    });
    expect(rows[0]).toMatchObject({
      contactName: null,
      contactPhone: '971500000001',
      conversationId: null,
      product: null,
      bankName: null,
      amount: null,
    });
  });

  it('drops malformed and repeated rows', () => {
    expect(parseNextProductCustomers(null)).toEqual([]);
    expect(parseNextProductCustomers({})).toEqual([]);
    const rows = parseNextProductCustomers([
      null,
      'x',
      { ...raw[0], contact_id: null },
      { ...raw[0], case_id: '' },
      { ...raw[0], closed_at: 'not a date' },
      raw[0],
      { ...raw[0], case_id: CASE2 },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].caseId).toBe(CASE1);
  });

  it('narrows with the waiting list filter on the case agent', () => {
    const rows = parseNextProductCustomers(raw);
    expect(
      filterWaitingChats(rows, { mode: 'own', userId: ME }).map(
        (r) => r.contactId
      )
    ).toEqual([A]);
    expect(
      filterWaitingChats(rows, { mode: 'all', userId: ME }).map(
        (r) => r.contactId
      )
    ).toEqual([B, A]);
    expect(
      filterWaitingChats(rows, {
        mode: 'all',
        userId: ME,
        assignedTo: OTHER,
      }).map((r) => r.contactId)
    ).toEqual([B]);
  });
});

describe('approvedDaysAgo', () => {
  it('counts whole days and never goes negative', () => {
    const [b, a] = parseNextProductCustomers(raw);
    expect(approvedDaysAgo(a, NOW)).toBe(40);
    expect(approvedDaysAgo(b, NOW + DAY - 1)).toBe(90);
    expect(approvedDaysAgo(a, NOW - 41 * DAY)).toBe(0);
  });
});

describe('nextProductHref', () => {
  it('opens the chat, or the customer page without one', () => {
    const [b, a] = parseNextProductCustomers(raw);
    expect(nextProductHref(a)).toBe(`/inbox?c=${C}`);
    expect(nextProductHref(b)).toBe(`/contacts/${B}`);
  });
});

describe('loadNextProductCustomers', () => {
  const client = (rpc: ReturnType<typeof vi.fn>) =>
    ({ rpc }) as unknown as SupabaseClient;

  it('passes the minimum days from TS and parses the answer', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: raw, error: null });
    const rows = await loadNextProductCustomers(client(rpc));
    expect(rpc).toHaveBeenCalledWith('worklist_next_product_customers', {
      p_min_days: NEXT_PRODUCT_MIN_DAYS,
      p_limit: NEXT_PRODUCT_LIMIT,
    });
    expect(NEXT_PRODUCT_MIN_DAYS).toBe(30);
    expect(rows?.map((r) => r.contactId)).toEqual([B, A]);
  });

  it('is null on an error (a database without 410) and never throws', async () => {
    const missing = vi.fn().mockResolvedValue({
      data: null,
      error: { code: 'PGRST202', message: 'not found' },
    });
    expect(await loadNextProductCustomers(client(missing))).toBeNull();
    const thrown = vi.fn().mockRejectedValue(new Error('offline'));
    expect(await loadNextProductCustomers(client(thrown))).toBeNull();
  });

  it('is an empty list on a good, empty read', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });
    expect(await loadNextProductCustomers(client(rpc))).toEqual([]);
  });
});
