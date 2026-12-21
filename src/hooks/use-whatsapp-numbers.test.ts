import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ answers: [] as unknown[] }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => {
    const query = {
      select: () => query,
      eq: () => query,
      order: async () => h.answers.shift(),
    };
    return { from: () => query };
  },
}));

import {
  mergeMyNumberIds,
  predictNumber,
  readAccountNumbers,
  type AccountNumber,
} from './use-whatsapp-numbers';

function num(id: string, extra: Partial<AccountNumber> = {}): AccountNumber {
  return {
    id,
    provider: 'openwa',
    label: id,
    waba_id: null,
    phone_number_id: `pn-${id}`,
    is_primary: false,
    status: 'connected',
    is_personal: false,
    user_id: null,
    access_restricted: false,
    ...extra,
  };
}

describe('readAccountNumbers', () => {
  it('does not remember a failed read as "no numbers"', async () => {
    h.answers = [
      { data: null, error: { message: 'Failed to fetch' } },
      { data: [num('a'), num('b')], error: null },
    ];
    await expect(readAccountNumbers('acc')).rejects.toBeTruthy();
    expect(await readAccountNumbers('acc')).toHaveLength(2);
    // The good answer is kept: no third read.
    expect(await readAccountNumbers('acc')).toHaveLength(2);
    expect(h.answers).toHaveLength(0);
  });
});

describe('mergeMyNumberIds', () => {
  it('adds the caller own personal number to the allocated ones', () => {
    expect(mergeMyNumberIds(['a', 'b'], ['p'])).toEqual(['a', 'b', 'p']);
  });
  it('does not repeat an id', () => {
    expect(mergeMyNumberIds(['a'], ['a'])).toEqual(['a']);
  });
});

describe('predictNumber and personal numbers (190)', () => {
  const company = num('company');
  const mine = num('mine', { is_personal: true, user_id: 'me' });

  it('never predicts a personal number, even when preferred', () => {
    expect(predictNumber([mine, company], 'openwa', ['mine'])?.id).toBe(
      'company'
    );
  });
  it('predicts nothing when only personal numbers exist', () => {
    expect(predictNumber([mine], 'openwa', ['mine'])).toBeNull();
  });
});
